import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkMustReject } from "../check-must-reject.mjs";
import { assertNoRedirectedConfig, assertPagesServices, assertPreviewBranch, buildPages, checkRuntimeSecrets, MIN_SIM_NETWORK_SECRET_LENGTH, PREVIEW_SIM_NETWORK_SECRET, d1MigrationCommands, deployPages, ensurePagesProjects, main as deployMain, makeRunner, originFor, projectNames, pushPreviewSecrets, scrubEnv, secretNamesOf, urlsFor } from "../deploy.mjs";
import { generateKeys, main as generateMain } from "../generate-keys.mjs";
import { pagesConfigFor, pagesServiceSafety, pagesServiceSafetyOfDir, parseToml, parseWranglerConfig, previewD1Pinned, previewSafety, previewSafetyOfFile } from "../lib/wrangler-config.mjs";
import { assertPublicJwk, generateJwkPair, mergeJwks, thumbprint, toPublicJwk } from "../lib/jwk.mjs";
import { branchAlias, hasPreviewEnv, loadTargets, PAGES_SECRET_ALLOWLIST, pagesUrl, PREVIEW_SECRET_ALLOWLIST, productionD1Of, projectFor, resolveTargets, validateTargets } from "../lib/targets.mjs";
import { publish } from "../publish-jwks.mjs";

const REAL_TARGETS = readFileSync(new URL("../../deploy/targets.json", import.meta.url), "utf8");

function tree(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "targets-"));
  const all = { ".github/deploy/targets.json": REAL_TARGETS, ...files };
  for (const [p, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    if (!p.endsWith("/")) writeFileSync(path.join(dir, p), text);
  }
  return dir;
}

test("the real targets.json validates and maps every origin", () => {
  const t = JSON.parse(REAL_TARGETS);
  validateTargets(t);
  assert.deepEqual(t.pages.map((p) => p.project), ["spendwrit-buyer", "spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c", "spendwrit-verifier"]);
  const authority = t.workers.find((w) => w.name === "spendwrit-authority");
  assert.ok(!authority.runtimeSecrets.includes("STRIPE_SIM_ACQUIRER_KEY"));
  assert.deepEqual(t.workers.find((w) => w.name === "spendwrit-sim-acquirer").runtimeSecrets, ["STRIPE_SIM_ACQUIRER_KEY", "SIM_NETWORK_WEBHOOK_SECRET"]);
  assert.throws(() => validateTargets({ ...t, pages: [{ ...t.pages[0], sources: [{ dir: "../x", output: "p", publicDir: "p" }] }] }), /bad source/);
});

test("empty repository: nothing resolves", () => {
  const dir = tree({});
  try {
    const r = resolveTargets(loadTargets(dir), dir);
    assert.equal(r.pages.length + r.workers.length + r.unlisted.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sources: per-origin dirs or one sites/supplier with configs; workers need their config file", () => {
  const dir = tree({
    "sites/buyer/public/index.html": "x",
    "sites/supplier/configs/a/public/index.html": "x",
    "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n[env.preview]\nname = "x"\n',
    "services/supplier-kit/wrangler.b.toml": 'name = "spendwrit-supplier-kit-b"\n',
    "services/extra/wrangler.toml": 'name = "spendwrit-extra"\n'
  });
  try {
    const r = resolveTargets(loadTargets(dir), dir);
    assert.deepEqual(r.pages.map((p) => [p.id, p.source.dir, p.source.config ?? null]), [
      ["buyer", "sites/buyer", null],
      ["supplier-a", "sites/supplier", "a"],
      ["supplier-b", "sites/supplier", "b"],
      ["supplier-c", "sites/supplier", "c"]
    ]);
    assert.deepEqual(r.workers.map((w) => [w.name, w.hasPreviewEnv]), [
      ["spendwrit-authority", true],
      ["spendwrit-supplier-kit-b", false]
    ]);
    assert.deepEqual(r.unlisted.map((u) => u.dir), ["services/extra"]);
    assert.deepEqual(r.missingPages, ["verifier"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withActionsFiles(dir, fn) {
  const saved = { out: process.env.GITHUB_OUTPUT, sum: process.env.GITHUB_STEP_SUMMARY };
  process.env.GITHUB_OUTPUT = path.join(dir, "out.txt");
  process.env.GITHUB_STEP_SUMMARY = path.join(dir, "summary.md");
  const restore = () => {
    for (const [k, v] of [["GITHUB_OUTPUT", saved.out], ["GITHUB_STEP_SUMMARY", saved.sum]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve()
    .then(fn)
    .finally(restore);
}

test("preview dry run: build without secrets, then deploy only preview-safe workers and prebuilt pages to pr-N", async () => {
  const dir = tree({
    "sites/buyer/package.json": JSON.stringify({ name: "@spendwrit/buyer", scripts: { build: "x" } }),
    "services/authority/wrangler.toml": "[env.preview]\n",
    "services/sim-acquirer/wrangler.toml": 'name = "spendwrit-sim-acquirer"\n'
  });
  try {
    await withActionsFiles(dir, async () => {
      const out = path.join(dir, "prebuilt");
      const built = await deployMain(["build", "--mode", "preview", "--pr", "42", "--out", out, "--dry-run"], { PATH: "/usr/bin", GH_TOKEN: "x", LLM_DEFAULT_KEY: "y" }, dir);
      assert.deepEqual(built.runner.log.map((l) => `${path.basename(l.cmd)} ${l.args.join(" ")}`), ["npm run build --workspace sites/buyer"]);
      assert.deepEqual(built.runner.log[0].env.sort(), ["PATH", "SITE_ORIGIN", "SPENDWRIT_DEPLOY"], "build env is replaced, not merged, and has no secrets");
      await assert.rejects(() => deployMain(["build", "--mode", "preview", "--out", out, "--dry-run"], { PATH: "/usr/bin" }, dir), /--pr <number> is required for a preview/);
      assert.deepEqual(JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")).pages, ["buyer"]);

      const { runner } = await deployMain(["preview", "--pr", "42", "--prebuilt", out, "--dry-run"], {}, dir);
      const cmds = runner.log.map((l) => `${l.cwd === dir ? "." : path.relative(dir, l.cwd)}: ${path.basename(l.cmd)} ${l.args.join(" ")}`);
      assert.deepEqual(cmds, [
        "services/authority: wrangler deploy --config wrangler.toml --env preview",
        ".: wrangler pages project list --json",
        ".: wrangler pages project create spendwrit-pv-buyer --production-branch main",
        `sites/buyer: wrangler pages deploy ${path.join(out, "buyer")} --project-name spendwrit-pv-buyer --branch pr-42 --commit-dirty=true`
      ]);
      assert.ok(!cmds.some((c) => c.includes("npm")), "the deploy step never builds");
      assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /^SPENDWRIT_BUYER_URL=https:\/\/pr-42\.spendwrit-pv-buyer\.pages\.dev$/m);
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /sim-acquirer.*not deployed/s);

      await assert.rejects(() => deployMain(["preview", "--pr", "42", "--dry-run"], {}, dir), /--prebuilt/);
      await assert.rejects(() => deployMain(["preview", "--pr", "42", "--branch", "main", "--prebuilt", out, "--dry-run"], {}, dir), /refusing to deploy a preview to branch "main"/);
      await assert.rejects(() => deployMain(["production", "--phase", "pages", "--dry-run"], {}, dir), /--prebuilt/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("previews use previewProject (separate preview account); production keeps project", () => {
  const t = JSON.parse(REAL_TARGETS);
  assert.deepEqual(t.pages.map((p) => p.previewProject), ["spendwrit-pv-buyer", "spendwrit-pv-supplier-a", "spendwrit-pv-supplier-b", "spendwrit-pv-supplier-c", "spendwrit-pv-verifier"]);
  const page = { id: "buyer", project: "spendwrit-buyer", previewProject: "spendwrit-pv-buyer", urlEnv: "SPENDWRIT_BUYER_URL", source: { dir: "sites/buyer", output: "public", publicDir: "public" } };
  assert.equal(projectFor(page, "preview"), "spendwrit-pv-buyer");
  assert.equal(projectFor(page, "production"), "spendwrit-buyer");
  assert.throws(() => projectFor({ ...page, previewProject: undefined }, "preview"), /no valid previewProject, refusing/);
  assert.throws(() => projectFor(page, "staging"), /unknown deploy mode/);

  assert.deepEqual(urlsFor({ pages: [page] }, { mode: "preview", pr: "9" }), [{ id: "buyer", urlEnv: "SPENDWRIT_BUYER_URL", url: "https://pr-9.spendwrit-pv-buyer.pages.dev" }]);
  assert.deepEqual(urlsFor({ pages: [page] }, { mode: "production" }), [{ id: "buyer", urlEnv: "SPENDWRIT_BUYER_URL", url: "https://spendwrit-buyer.pages.dev" }]);

  const cmds = (mode) => {
    const runner = makeRunner({ dryRun: true, strip: new Set() });
    ensurePagesProjects(runner, "/r", [page], mode);
    deployPages(runner, "/r", page, { branch: mode === "preview" ? "pr-9" : "main", mode, prebuilt: "/p" });
    return runner.log.map((l) => l.args.join(" "));
  };
  assert.deepEqual(cmds("preview"), ["pages project list --json", "pages project create spendwrit-pv-buyer --production-branch main", "pages deploy /p/buyer --project-name spendwrit-pv-buyer --branch pr-9 --commit-dirty=true"]);
  assert.deepEqual(cmds("production"), ["pages project list --json", "pages project create spendwrit-buyer --production-branch main", "pages deploy /p/buyer --project-name spendwrit-buyer --branch main --commit-dirty=true"]);
});

test("production dry run deploys pages to project and outputs production URLs", async () => {
  const dir = tree({ "sites/verifier/public/index.html": "x" });
  try {
    await withActionsFiles(dir, async () => {
      const out = path.join(dir, "prebuilt");
      mkdirSync(path.join(out, "verifier"), { recursive: true });
      const { runner } = await deployMain(["production", "--phase", "pages", "--prebuilt", out, "--dry-run"], {}, dir);
      assert.deepEqual(runner.log.map((l) => l.args.join(" ")).slice(1), [
        "pages project create spendwrit-verifier --production-branch main",
        `pages deploy ${path.join(out, "verifier")} --project-name spendwrit-verifier --branch main --commit-dirty=true`
      ]);
      assert.ok(!runner.log.some((l) => l.args.join(" ").includes("spendwrit-pv-")), "production never touches a preview project");
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /verifier: https:\/\/spendwrit-verifier\.pages\.dev/);

      await deployMain(["urls", "--mode", "preview", "--pr", "5"], {}, dir);
      await deployMain(["urls", "--mode", "production"], {}, dir);
      const outputs = readFileSync(process.env.GITHUB_OUTPUT, "utf8");
      assert.match(outputs, /^SPENDWRIT_VERIFIER_URL=https:\/\/pr-5\.spendwrit-pv-verifier\.pages\.dev$/m);
      assert.match(outputs, /^SPENDWRIT_VERIFIER_URL=https:\/\/spendwrit-verifier\.pages\.dev$/m);
      await assert.rejects(() => deployMain(["urls"], {}, dir), /--mode preview\|production/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("targets.json: previewProject is required, validated like project and never a production project", () => {
  const t = JSON.parse(REAL_TARGETS);
  const withPage0 = (patch) => ({ ...t, pages: [{ ...t.pages[0], ...patch }, ...t.pages.slice(1)] });
  assert.throws(() => validateTargets(withPage0({ previewProject: undefined })), /bad previewProject name for buyer/);
  assert.throws(() => validateTargets(withPage0({ previewProject: "Spendwrit_PV" })), /bad previewProject name/);
  assert.throws(() => validateTargets(withPage0({ previewProject: "-pv-buyer" })), /bad previewProject name/);
  assert.throws(() => validateTargets(withPage0({ previewProject: `pv-${"x".repeat(60)}` })), /bad previewProject name/);
  assert.throws(() => validateTargets(withPage0({ previewProject: "spendwrit-buyer" })), /listed twice/);
  assert.throws(() => validateTargets(withPage0({ previewProject: "spendwrit-verifier" })), /listed twice/);
  assert.throws(() => validateTargets(withPage0({ previewProject: "spendwrit-pv-verifier" })), /listed twice/);
  assert.throws(() => validateTargets(withPage0({ project: "spendwrit-pv-supplier-a" })), /listed twice/);
});

test("each site builds with SITE_ORIGIN = its own origin: pr-<N>.<previewProject>.pages.dev on a preview, <project>.pages.dev in production", () => {
  const t = JSON.parse(REAL_TARGETS);
  const pages = t.pages.map((p) => ({ id: p.id, project: p.project, previewProject: p.previewProject, urlEnv: p.urlEnv, source: { ...p.sources[0] } }));
  const build = (mode, pr, env = { PATH: "/bin" }) => {
    const seen = [];
    const runner = { dryRun: true, log: [], run: (cmd, args, opts) => { seen.push(opts.cleanEnv); return { status: 0 }; } };
    const root = mkdtempSync(path.join(os.tmpdir(), "origin-"));
    try {
      for (const p of pages) {
        mkdirSync(path.join(root, p.source.dir), { recursive: true });
        writeFileSync(path.join(root, p.source.dir, "package.json"), JSON.stringify({ scripts: { build: "x" } }));
      }
      buildPages(runner, root, pages, { mode, pr, out: path.join(root, "out"), env });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    return seen.map((e) => e.SITE_ORIGIN);
  };
  // Matches urlsFor (what e2e-preview and the deploy report), site by site.
  const preview = build("preview", "31", { PATH: "/bin", SITE_ORIGIN: "https://spendwrit-buyer.pages.dev" });
  assert.deepEqual(preview, ["https://pr-31.spendwrit-pv-buyer.pages.dev", "https://pr-31.spendwrit-pv-supplier-a.pages.dev", "https://pr-31.spendwrit-pv-supplier-b.pages.dev", "https://pr-31.spendwrit-pv-supplier-c.pages.dev", "https://pr-31.spendwrit-pv-verifier.pages.dev"], "an inherited SITE_ORIGIN never survives into a preview build");
  assert.deepEqual(preview, urlsFor({ pages }, { mode: "preview", pr: "31" }).map((u) => u.url));
  assert.deepEqual(preview, pages.map((p) => pagesUrl(projectFor(p, "preview"), "pr-31")));
  const production = build("production", undefined, { PATH: "/bin", SITE_ORIGIN: "https://pr-31.spendwrit-pv-buyer.pages.dev" });
  assert.deepEqual(production, ["https://spendwrit-buyer.pages.dev", "https://spendwrit-supplier-a.pages.dev", "https://spendwrit-supplier-b.pages.dev", "https://spendwrit-supplier-c.pages.dev", "https://spendwrit-verifier.pages.dev"]);
  assert.deepEqual(production, urlsFor({ pages }, { mode: "production" }).map((u) => u.url));
  // Production ignores a stray PR number; a preview without a plain number is refused.
  assert.deepEqual(build("production", "31"), production);
  for (const bad of [undefined, "", "abc", "31; rm -rf /", "-1", "3.1"]) {
    assert.throws(() => build("preview", bad), /--pr <number> is required for a preview/, String(bad));
    assert.throws(() => originFor(pages[0], { mode: "preview", pr: bad }), /--pr <number>/);
  }
  assert.equal(originFor(pages[0], { mode: "preview", pr: 7 }), "https://pr-7.spendwrit-pv-buyer.pages.dev");
});

test("build refuses to run with Cloudflare credentials and strips secret-looking variables", () => {
  assert.throws(() => buildPages(makeRunner({ dryRun: true }), ".", [], { mode: "production", out: mkdtempSync(path.join(os.tmpdir(), "build-")), env: { CLOUDFLARE_API_TOKEN: "t" } }), /refusing to build with CLOUDFLARE_API_TOKEN/);
  const env = scrubEnv({
    PATH: "/bin",
    HOME: "/h",
    CI: "true",
    RUNNER_TEMP: "/tmp",
    CLOUDFLARE_ACCOUNT_ID: "a",
    GITHUB_TOKEN: "g",
    ACTIONS_ID_TOKEN_REQUEST_URL: "u",
    STRIPE_SECRET_KEY: "s",
    LLM_DEFAULT_KEY: "k",
    MANDATE_SIGNING_JWK: "j",
    NPM_CONFIG_PASSWORD: "p"
  });
  assert.deepEqual(Object.keys(env).sort(), ["CI", "HOME", "PATH", "RUNNER_TEMP"]);
});

test("preview branch guard", () => {
  assertPreviewBranch("pr-7");
  for (const b of ["main", "master", "production", "pr-", "pr-1x", undefined]) assert.throws(() => assertPreviewBranch(b), /refusing/);
});

test("TOML subset reader", () => {
  const cfg = parseToml(`
name = "spendwrit-authority" # comment
main = 'src/index.ts'
compatibility_flags = [
  "nodejs_compat", # trailing
]
workers_dev = false
limits = { cpu_ms = 50 }
"quoted.key" = 1

[[d1_databases]]
binding = "DB"
database_name = "spendwrit"
database_id = "1111"

[env.preview]
name = "spendwrit-authority-preview"

[[env.preview.d1_databases]]
binding = "DB"
database_name = "spendwrit-preview"
database_id = "2222"

[[env.preview.durable_objects.bindings]]
name = "LEDGER"
class_name = "Ledger"
`);
  assert.equal(cfg.name, "spendwrit-authority");
  assert.deepEqual(cfg.compatibility_flags, ["nodejs_compat"]);
  assert.equal(cfg.limits.cpu_ms, 50);
  assert.equal(cfg["quoted.key"], 1);
  assert.equal(cfg.env.preview.d1_databases[0].database_id, "2222");
  assert.equal(cfg.env.preview.durable_objects.bindings[0].class_name, "Ledger");
  assert.throws(() => parseToml('a = """x"""'), /multi-line/);
  assert.throws(() => parseToml("a = 1\na = 2"), /duplicate/);
  assert.throws(() => parseToml("a = @"), /unsupported/);
  assert.deepEqual(parseWranglerConfig('{ // c\n "name": "x", /* y */ "env": { "preview": {}, }, }', "wrangler.jsonc"), { name: "x", env: { preview: {} } });
});

test("preview safety: [env.preview] must declare its own bindings, not production's", () => {
  const prod = new Set(["spendwrit-authority", "spendwrit-sim-acquirer"]);
  const base = { name: "spendwrit-authority", d1_databases: [{ binding: "DB", database_name: "sw", database_id: "1" }], kv_namespaces: [{ binding: "KV", id: "k1" }] };
  const own = { d1_databases: [{ binding: "DB", database_name: "sw-preview", database_id: "2" }], kv_namespaces: [{ binding: "KV", id: "k2" }] };
  assert.deepEqual(previewSafety({ ...base, env: { preview: own } }, prod), { ok: true, reason: null });
  assert.match(previewSafety(base, prod).reason, /no \[env.preview\]/);
  assert.match(previewSafety({ ...base, env: { preview: { d1_databases: own.d1_databases } } }, prod).reason, /does not declare its own kv_namespaces/);
  assert.match(previewSafety({ ...base, env: { preview: { ...own, kv_namespaces: [{ binding: "KV", id: "k1" }] } } }, prod).reason, /shares production data: kv_namespaces id=k1/);
  assert.match(previewSafety({ ...base, env: { preview: { ...own, name: base.name } } }, prod).reason, /must end in -preview/);
  assert.match(previewSafety({ ...base, env: { preview: { ...own, name: "spendwrit-authority-staging" } } }, prod).reason, /must end in -preview/);
  assert.deepEqual(previewSafety({ ...base, env: { preview: { ...own, name: `${base.name}-preview` } } }, prod), { ok: true, reason: null });
  assert.match(previewSafety({ ...base, env: { preview: { ...own, d1_databases: [{ binding: "DB", database_name: "sw", database_id: "3" }] } } }, prod).reason, /database_name=sw/);
  const doCfg = { name: "spendwrit-authority", durable_objects: { bindings: [{ name: "L", class_name: "Ledger" }] } };
  assert.equal(previewSafety({ ...doCfg, env: { preview: { durable_objects: { bindings: [{ name: "L", class_name: "Ledger" }] } } } }, prod).ok, true, "own DO namespace in the -preview script");
  assert.match(previewSafety({ ...doCfg, env: { preview: { durable_objects: { bindings: [{ name: "L", class_name: "Ledger", script_name: "spendwrit-authority" }] } } } }, prod).reason, /production Worker/);
  assert.match(previewSafety({ name: "x", env: { preview: { services: [{ binding: "AUTHORITY", service: "spendwrit-authority" }] } } }, prod).reason, /service binding/);
  assert.match(previewSafety({ name: "x", routes: [{ pattern: "a.example/*" }], env: { preview: { route: "a.example/*" } } }, prod).reason, /route/);

  const dir = mkdtempSync(path.join(os.tmpdir(), "wcfg-"));
  try {
    writeFileSync(path.join(dir, "w.toml"), "this is not toml");
    assert.match(previewSafetyOfFile(path.join(dir, "w.toml"), prod).reason, /could not be read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTargets: a worker whose preview shares production data is not deployed as a preview", async () => {
  const dir = tree({
    "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n[[kv_namespaces]]\nbinding = "KV"\nid = "prod"\n[env.preview]\n[[env.preview.kv_namespaces]]\nbinding = "KV"\nid = "prod"\n'
  });
  try {
    await withActionsFiles(dir, async () => {
      const { runner } = await deployMain(["preview", "--pr", "3", "--dry-run"], {}, dir);
      assert.equal(runner.log.length, 0);
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /shares production data/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview without a Cloudflare token fails once something exists", async () => {
  const dir = tree({ "sites/buyer/public/index.html": "x" });
  const saved = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path.join(dir, "summary.md");
  try {
    await assert.rejects(() => deployMain(["preview", "--pr", "1"], {}, dir), /CLOUDFLARE_API_TOKEN/);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("URLs and branch aliases", () => {
  assert.equal(pagesUrl("spendwrit-buyer"), "https://spendwrit-buyer.pages.dev");
  assert.equal(pagesUrl("spendwrit-buyer", "pr-7"), "https://pr-7.spendwrit-buyer.pages.dev");
  assert.equal(branchAlias("Feature/X_y"), "feature-x-y");
  assert.deepEqual(urlsFor({ pages: [{ id: "buyer", urlEnv: "SPENDWRIT_BUYER_URL", project: "spendwrit-buyer" }] }, { mode: "production" }), [
    { id: "buyer", urlEnv: "SPENDWRIT_BUYER_URL", url: "https://spendwrit-buyer.pages.dev" }
  ]);
  assert.deepEqual([...projectNames('noise\n[{"name":"spendwrit-buyer","domains":["spendwrit-buyer.pages.dev"]}]')].includes("spendwrit-buyer"), true);
  assert.equal(projectNames('\u25b2 [WARNING] something\n[{"Project Name":"spendwrit-verifier"}]').has("spendwrit-verifier"), true);
  assert.equal(projectNames("garbage").size, 0);
});

test("hasPreviewEnv recognises [env.preview] and nested tables", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "toml-"));
  try {
    const f = path.join(dir, "w.toml");
    writeFileSync(f, "[env.preview.vars]\nX=1\n");
    assert.equal(hasPreviewEnv(f), true);
    writeFileSync(f, "[[env.preview.services]]\nbinding='A'\n");
    assert.equal(hasPreviewEnv(f), true);
    writeFileSync(f, "# [env.preview] is not here\n[env.production]\n");
    assert.equal(hasPreviewEnv(f), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JWK generation: ES256 and Ed25519, thumbprint kids, public part has no private members", () => {
  const es = generateJwkPair("ES256", "buyer-mandate", new Date("2026-12-19T00:00:00Z"));
  assert.equal(es.privateJwk.kty, "EC");
  assert.ok(es.privateJwk.d);
  assert.match(es.publicJwk.kid, /^buyer-mandate-20261219-[A-Za-z0-9_-]{8}$/);
  assert.equal(es.publicJwk.alg, "ES256");
  assert.equal("d" in es.publicJwk, false);

  const ed = generateJwkPair("Ed25519", "buyer-web-bot-auth");
  assert.equal(ed.publicJwk.crv, "Ed25519");
  assert.equal(ed.publicJwk.kid, thumbprint(ed.publicJwk));
  assert.equal("d" in ed.publicJwk, false);

  assert.throws(() => assertPublicJwk({ ...es.publicJwk, d: "x" }), /private member "d"/);
  assert.throws(() => assertPublicJwk({ kty: "oct", k: "x", kid: "a" }), /private member "k"/);
  assert.deepEqual(toPublicJwk(es.privateJwk), es.publicJwk);
});

test("RFC 7638 thumbprint matches the RFC's example shape", () => {
  // RFC 8037 appendix A.3 Ed25519 example.
  const jwk = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" };
  assert.equal(thumbprint(jwk), "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k");
});

test("mergeJwks keeps old keys and refuses private ones", () => {
  const a = generateJwkPair("ES256", "a").publicJwk;
  const b = generateJwkPair("ES256", "b").publicJwk;
  const first = mergeJwks(null, [a]);
  const second = mergeJwks(first.text, [a, b]);
  assert.deepEqual(second.added, [b.kid]);
  assert.deepEqual(JSON.parse(second.text).keys.map((k) => k.kid), [a.kid, b.kid]);
  assert.throws(() => mergeJwks(JSON.stringify({ keys: [{ ...a, d: "x" }] }), []), /private/);
});

test("generateKeys: skips existing secrets unless rotating; private JWK only goes to put()", () => {
  const dir = tree({ "services/authority/wrangler.toml": "", "services/supplier-kit/wrangler.a.toml": "" });
  try {
    const resolved = resolveTargets(loadTargets(dir), dir);
    const puts = [];
    const cf = (existing) => ({
      list: (w) => {
        if (w === "spendwrit-supplier-kit-a") throw new Error("cannot list secrets of spendwrit-supplier-kit-a");
        return new Set(existing);
      },
      put: (w, n, v) => puts.push({ w, n, v: JSON.parse(v) })
    });
    const first = generateKeys({ resolved, rotate: false, cf: cf(["MANDATE_SIGNING_JWK"]) });
    assert.deepEqual(first.rows.map((r) => [r.secret, r.action.split(" ")[0]]), [
      ["MANDATE_SIGNING_JWK", "skipped"],
      ["RECEIPT_SIGNING_JWK", "generated"],
      ["APPROVAL_SIGNING_JWK", "generated"],
      ["WEB_BOT_AUTH_SIGNING_JWK", "generated"],
      ["QUOTE_SIGNING_JWK", "error:"]
    ]);
    assert.equal(first.errors.length, 1);
    assert.deepEqual(puts.map((p) => p.n), ["RECEIPT_SIGNING_JWK", "APPROVAL_SIGNING_JWK", "WEB_BOT_AUTH_SIGNING_JWK"]);
    assert.ok(puts.every((p) => typeof p.v.d === "string"));
    assert.ok(first.published.every((p) => !("d" in p.jwk)));
    assert.deepEqual(first.published.map((p) => [p.site, p.file]), [
      ["buyer", ".well-known/jwks.json"],
      ["buyer", ".well-known/jwks.json"],
      ["buyer", ".well-known/http-message-signatures-directory"]
    ]);

    // The run that adds the approval key to a deployment that already has the others makes only that one.
    const added = generateKeys({ resolved, rotate: false, cf: cf(["MANDATE_SIGNING_JWK", "RECEIPT_SIGNING_JWK", "WEB_BOT_AUTH_SIGNING_JWK"]) });
    assert.deepEqual(added.published.map((p) => p.secret), ["APPROVAL_SIGNING_JWK"]);
    assert.match(added.published[0].jwk.kid, /^buyer-approval-\d{8}-/);

    const rotated = generateKeys({ resolved, rotate: true, cf: cf(["MANDATE_SIGNING_JWK"]) });
    assert.equal(rotated.rows[0].action, "rotated");

    // A failing put for one key doesn't stop the others or lose their public JWKs.
    const flaky = {
      list: () => new Set(),
      put: (w, n) => {
        if (n === "RECEIPT_SIGNING_JWK") throw new Error("wrangler secret put failed");
      }
    };
    const partial = generateKeys({ resolved, rotate: false, cf: flaky });
    assert.deepEqual(partial.published.map((p) => p.secret), ["MANDATE_SIGNING_JWK", "APPROVAL_SIGNING_JWK", "WEB_BOT_AUTH_SIGNING_JWK", "QUOTE_SIGNING_JWK"]);
    assert.equal(partial.errors.length, 1);
    assert.match(partial.rows.find((r) => r.secret === "RECEIPT_SIGNING_JWK").action, /^error/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generate-keys main always writes public-keys.json, even when listing or put fails", async () => {
  const dir = tree({ "services/authority/wrangler.toml": "" });
  const out = path.join(dir, "out");
  try {
    await withActionsFiles(dir, async () => {
      const silence = process.stdout.write;
      process.stdout.write = () => true;
      let res;
      try {
        res = generateMain([out], { ROTATE: "false" }, {
          root: dir,
          cf: {
            list: () => new Set(),
            put: (w, n) => {
              if (n === "WEB_BOT_AUTH_SIGNING_JWK") throw new Error("boom");
            }
          }
        });
      } finally {
        process.stdout.write = silence;
      }
      const written = JSON.parse(readFileSync(path.join(out, "public-keys.json"), "utf8"));
      assert.deepEqual(written.map((p) => p.secret), ["MANDATE_SIGNING_JWK", "RECEIPT_SIGNING_JWK", "APPROVAL_SIGNING_JWK"]);
      assert.ok(written.every((p) => !("d" in p.jwk)));
      assert.equal(res.errors.length, 1);
      assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /^errors=true$/m);

      rmSync(path.join(dir, ".github/deploy/targets.json"));
      const broken = generateMain([out], {}, { root: dir, cf: { list: () => new Set(), put: () => {} } });
      assert.equal(broken.errors.length, 1);
      assert.deepEqual(JSON.parse(readFileSync(path.join(out, "public-keys.json"), "utf8")), []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publish writes public keys into the site's publicDir and keeps old ones", () => {
  const dir = tree({ "sites/supplier/configs/a/public/index.html": "x" });
  try {
    const k1 = generateJwkPair("ES256", "buyer-mandate").publicJwk;
    const k2 = generateJwkPair("ES256", "supplier-a-quote").publicJwk;
    const changed = publish(
      [
        { site: "buyer", file: ".well-known/jwks.json", jwk: k1 },
        { site: "supplier-a", file: ".well-known/jwks.json", jwk: k2 }
      ],
      dir
    );
    assert.deepEqual(changed.map((c) => c.file), ["sites/buyer/public/.well-known/jwks.json", "sites/supplier/configs/a/public/.well-known/jwks.json"]);
    const k3 = generateJwkPair("ES256", "buyer-mandate").publicJwk;
    publish([{ site: "buyer", file: ".well-known/jwks.json", jwk: k3 }], dir);
    const keys = JSON.parse(readFileSync(path.join(dir, "sites/buyer/public/.well-known/jwks.json"), "utf8")).keys;
    assert.deepEqual(keys.map((k) => k.kid), [k1.kid, k3.kid]);
    assert.throws(() => publish([{ site: "buyer", file: ".well-known/jwks.json", jwk: { ...k1, d: "x" } }], dir), /private/);
    assert.throws(() => publish([{ site: "buyer", file: "../../x", jwk: k1 }], dir), /bad file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("must-reject fixtures: present and parse", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mr-"));
  try {
    assert.equal(checkMustReject(path.join(dir, "missing")).ok, false);
    mkdirSync(path.join(dir, "mr"));
    assert.equal(checkMustReject(path.join(dir, "mr")).ok, false, "empty dir");
    writeFileSync(path.join(dir, "mr/cases.json"), JSON.stringify({ cases: [{ id: "float-amount" }, { id: "empty-merchant" }] }));
    writeFileSync(path.join(dir, "mr/more.jsonl"), '{"id":"replay"}\n\n{"id":"jpy-x100"}\n');
    writeFileSync(path.join(dir, "mr/README.md"), "notes");
    const ok = checkMustReject(path.join(dir, "mr"));
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.files.map((f) => f.cases), [2, 2]);
    writeFileSync(path.join(dir, "mr/bad.json"), "{");
    assert.equal(checkMustReject(path.join(dir, "mr")).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const REAL_AUTHORITY = readFileSync(new URL("../../../services/authority/wrangler.toml", import.meta.url), "utf8");
const PROD_WORKERS = new Set(JSON.parse(REAL_TARGETS).workers.map((w) => w.name));

test("authority wrangler.toml: preview is safe and its D1 database_id differs from production", () => {
  const cfg = parseToml(REAL_AUTHORITY);
  assert.deepEqual(previewSafety(cfg, PROD_WORKERS), { ok: true, reason: null });
  const [prod] = cfg.d1_databases;
  const [prev] = cfg.env.preview.d1_databases;
  assert.equal(prod.database_name, "spendwrit-authority");
  assert.equal(prev.database_name, "spendwrit-authority-preview");
  assert.match(prod.database_id, /^[0-9a-f-]{36}$/);
  assert.match(prev.database_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(prev.database_id, prod.database_id);
  assert.deepEqual(d1MigrationCommands(cfg, { mode: "production", configFile: "wrangler.toml" }), [
    ["d1", "migrations", "apply", "spendwrit-authority", "--remote", "--config", "wrangler.toml"]
  ]);
  const t = JSON.parse(REAL_TARGETS);
  const d1Pins = { previewD1: t.workers.find((w) => w.name === "spendwrit-authority").previewD1, productionD1: productionD1Of(t) };
  assert.deepEqual(previewD1Pinned(cfg, d1Pins), { ok: true, reason: null });
  assert.deepEqual(d1MigrationCommands(cfg, { mode: "preview", configFile: "wrangler.toml", d1Pins }), [
    ["d1", "migrations", "apply", "spendwrit-authority-preview", "--remote", "--config", "wrangler.toml", "--env", "preview"]
  ]);
});

test("preview safety: D1 database_id must be the preview's own", () => {
  const base = { name: "w", d1_databases: [{ binding: "DB", database_name: "sw", database_id: "id-prod" }] };
  assert.match(previewSafety({ ...base, env: { preview: { d1_databases: [{ binding: "DB", database_name: "sw-preview", database_id: "id-prod" }] } } }).reason, /shares production data: d1_databases database_id=id-prod/);
  assert.match(previewSafety({ ...base, env: { preview: { d1_databases: [{ binding: "DB", database_name: "sw-preview" }] } } }).reason, /DB has no database_id of its own/);
  assert.equal(previewSafety({ name: "w", d1_databases: [{ binding: "DB", database_name: "sw" }], env: { preview: { d1_databases: [{ binding: "DB", database_name: "sw-preview" }] } } }).ok, true, "unpinned production may stay unpinned");
});

test("d1MigrationCommands: only databases with migrations_dir; previews never touch a production database", () => {
  const prod = [{ binding: "DB", database_name: "sw", database_id: "p", migrations_dir: "migrations" }, { binding: "CACHE", database_name: "cache", database_id: "c" }];
  const opts = { configFile: "w.toml" };
  assert.deepEqual(d1MigrationCommands({ d1_databases: prod }, { ...opts, mode: "production" }), [["d1", "migrations", "apply", "sw", "--remote", "--config", "w.toml"]]);
  assert.deepEqual(d1MigrationCommands({ d1_databases: prod }, { ...opts, mode: "preview" }), [], "no [env.preview]: nothing");
  assert.deepEqual(d1MigrationCommands({}, { ...opts, mode: "production" }), []);
  const withPreview = (d1) => ({ d1_databases: prod, env: { preview: { d1_databases: d1 } } });
  assert.throws(() => d1MigrationCommands(withPreview([{ binding: "DB", database_name: "sw", database_id: "x", migrations_dir: "m" }]), { ...opts, mode: "preview" }), /production database/);
  assert.throws(() => d1MigrationCommands(withPreview([{ binding: "DB", database_name: "sw-preview", database_id: "p", migrations_dir: "m" }]), { ...opts, mode: "preview" }), /production database/);
  assert.throws(() => d1MigrationCommands(withPreview([{ binding: "DB", migrations_dir: "m" }]), { ...opts, mode: "preview" }), /production database/, "a bare binding could resolve to production");
  const d1Pins = { previewD1: [{ database_name: "sw-preview", database_id: "q" }], productionD1: [{ database_name: "sw", database_id: "p" }] };
  assert.deepEqual(d1MigrationCommands(withPreview([{ binding: "DB", database_name: "sw-preview", database_id: "q", migrations_dir: "m" }]), { ...opts, mode: "preview", d1Pins }), [
    ["d1", "migrations", "apply", "sw-preview", "--remote", "--config", "w.toml", "--env", "preview"]
  ]);
});

test("targets.json: SESSION_HMAC_KEY goes to the authority in production and preview; previewSecrets has an allowlist", () => {
  const t = JSON.parse(REAL_TARGETS);
  const authority = t.workers.find((w) => w.name === "spendwrit-authority");
  assert.ok(authority.runtimeSecrets.includes("SESSION_HMAC_KEY"));
  assert.deepEqual(authority.previewSecrets, ["SESSION_HMAC_KEY"]);
  assert.deepEqual([...PREVIEW_SECRET_ALLOWLIST], ["SESSION_HMAC_KEY"]);
  for (const w of t.workers) if (w.name !== "spendwrit-authority") assert.equal(w.previewSecrets, undefined, `${w.name} gets no preview secrets`);
  const withPreviewSecrets = (list) => ({ ...t, workers: t.workers.map((w) => (w.name === authority.name ? { ...w, previewSecrets: list } : w)) });
  assert.throws(() => validateTargets(withPreviewSecrets(["STRIPE_SECRET_KEY"])), /may not be pushed into a preview Worker/);
  assert.throws(() => validateTargets(withPreviewSecrets("SESSION_HMAC_KEY")), /must be a list/);
});

const D1_WORKER = `name = "spendwrit-authority"
[[d1_databases]]
binding = "AUTHORITY_DB"
database_name = "spendwrit-authority"
database_id = "c66e9486-795d-4f17-b90e-5e2a9f900dcc"
migrations_dir = "migrations"
[env.preview]
name = "spendwrit-authority-preview"
[[env.preview.d1_databases]]
binding = "AUTHORITY_DB"
database_name = "spendwrit-authority-preview"
database_id = "dedbe92c-a4d4-4172-9a8d-2b117b7352fb"
migrations_dir = "migrations"
`;

test("preview deploy: migrate the preview D1, deploy, then push SESSION_HMAC_KEY on stdin only", async () => {
  const dir = tree({ "services/authority/wrangler.toml": D1_WORKER });
  const value = "synthetic-preview-hmac-value";
  try {
    await withActionsFiles(dir, async () => {
      const { runner } = await deployMain(["preview", "--pr", "7", "--dry-run"], { SESSION_HMAC_KEY: value, STRIPE_SECRET_KEY: "nope" }, dir);
      const cmds = runner.log.map((l) => `${path.relative(dir, l.cwd)}: ${path.basename(l.cmd)} ${l.args.join(" ")}${l.stdin ? " <stdin" : ""}`);
      assert.deepEqual(cmds, [
        "services/authority: wrangler d1 migrations apply spendwrit-authority-preview --remote --config wrangler.toml --env preview",
        "services/authority: wrangler deploy --config wrangler.toml --env preview",
        "services/authority: wrangler secret put SESSION_HMAC_KEY --config wrangler.toml --env preview <stdin"
      ]);
      assert.ok(!JSON.stringify(runner.log).includes(value), "the value is not in the runner log");
      assert.ok(!cmds.some((c) => /STRIPE|spendwrit-authority(?!-preview)\b --remote/.test(c)));
      const sum = readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8");
      assert.match(sum, /D1 migrations applied to spendwrit-authority-preview; SESSION_HMAC_KEY updated/);
      assert.ok(!sum.includes(value));

      const unset = await deployMain(["preview", "--pr", "7", "--dry-run"], {}, dir);
      assert.ok(!unset.runner.log.some((l) => l.args[0] === "secret"), "unset: nothing pushed");
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /SESSION_HMAC_KEY not set in the preview environment, skipped/);

      const prod = await deployMain(["production", "--phase", "workers", "--dry-run"], { SESSION_HMAC_KEY: value }, dir);
      assert.deepEqual(prod.runner.log.map((l) => l.args.join(" ")), [
        "d1 migrations apply spendwrit-authority --remote --config wrangler.toml",
        "deploy --config wrangler.toml"
      ], "production secrets are pushed by the workflow, not deploy.mjs");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PROD_D1_ID = "c66e9486-795d-4f17-b90e-5e2a9f900dcc";
const PREVIEW_D1_ID = "dedbe92c-a4d4-4172-9a8d-2b117b7352fb";
const previewOnlyD1 = (name, id) => `name = "spendwrit-authority"
[env.preview]
name = "spendwrit-authority-preview"
[[env.preview.d1_databases]]
binding = "AUTHORITY_DB"
database_name = "${name}"
database_id = "${id}"
migrations_dir = "migrations"
`;

test("targets.json pins the authority's production and preview D1 databases", () => {
  const t = JSON.parse(REAL_TARGETS);
  const authority = t.workers.find((w) => w.name === "spendwrit-authority");
  assert.deepEqual(authority.productionD1, [{ database_name: "spendwrit-authority", database_id: PROD_D1_ID }]);
  assert.deepEqual(authority.previewD1, [{ database_name: "spendwrit-authority-preview", database_id: PREVIEW_D1_ID }]);
  const withPreviewD1 = (list) => ({ ...t, workers: t.workers.map((w) => (w.name === authority.name ? { ...w, previewD1: list } : w)) });
  assert.throws(() => validateTargets(withPreviewD1([{ database_name: "x-preview", database_id: PROD_D1_ID }])), /names a production D1/);
  assert.throws(() => validateTargets(withPreviewD1([{ database_name: "spendwrit-authority", database_id: PREVIEW_D1_ID }])), /names a production D1/);
  assert.throws(() => validateTargets(withPreviewD1([{ database_name: "x", database_id: "not-a-uuid" }])), /bad previewD1 entry/);
  assert.throws(() => validateTargets(withPreviewD1("x")), /must be a list/);
});

test("preview refuses a production D1 placed only under [env.preview] (security review repro)", async () => {
  // No top-level D1, so the per-config comparison in previewSafety finds nothing to compare.
  for (const [name, id] of [["spendwrit-authority", PROD_D1_ID], ["spendwrit-authority", PREVIEW_D1_ID], ["spendwrit-authority-preview", PROD_D1_ID]]) {
    const cfg = parseToml(previewOnlyD1(name, id));
    assert.equal(previewSafety(cfg, PROD_WORKERS).ok, true, "the old guard alone passes it");
    const t = JSON.parse(REAL_TARGETS);
    const d1Pins = { previewD1: t.workers.find((w) => w.name === "spendwrit-authority").previewD1, productionD1: productionD1Of(t) };
    assert.match(previewD1Pinned(cfg, d1Pins).reason, /is a production D1 database/);
    assert.throws(() => d1MigrationCommands(cfg, { mode: "preview", configFile: "wrangler.toml", d1Pins }), /refusing to migrate or deploy a preview/);
    const dir = tree({ "services/authority/wrangler.toml": previewOnlyD1(name, id) });
    try {
      await withActionsFiles(dir, async () => {
        const { runner } = await deployMain(["preview", "--pr", "7", "--dry-run"], { SESSION_HMAC_KEY: "synthetic" }, dir);
        assert.deepEqual(runner.log, [], "nothing migrated, deployed or pushed");
        assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /not deployed \(.*production D1 database/);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("preview refuses an unpinned D1 and accepts only the pinned pair", async () => {
  const t = JSON.parse(REAL_TARGETS);
  const d1Pins = { previewD1: t.workers.find((w) => w.name === "spendwrit-authority").previewD1, productionD1: productionD1Of(t) };
  const other = "0f0f0f0f-0000-4000-8000-000000000000";
  assert.match(previewD1Pinned(parseToml(previewOnlyD1("spendwrit-authority-preview", other)), d1Pins).reason, /not a pinned preview database/);
  assert.match(previewD1Pinned(parseToml(previewOnlyD1("some-other-db", PREVIEW_D1_ID)), d1Pins).reason, /not a pinned preview database/);
  assert.match(previewD1Pinned(parseToml(previewOnlyD1("spendwrit-authority-preview", PREVIEW_D1_ID)), {}).reason, /not a pinned preview database/, "no pins: refused");
  assert.match(previewD1Pinned({ env: { preview: { d1_databases: [{ binding: "DB", database_name: "spendwrit-authority-preview" }] } } }, d1Pins).reason, /both database_name and database_id/);
  assert.throws(() => d1MigrationCommands(parseToml(previewOnlyD1("spendwrit-authority-preview", other)), { mode: "preview", configFile: "w.toml", d1Pins }), /not a pinned preview database/);
  const unpinned = tree({ "services/authority/wrangler.toml": previewOnlyD1("spendwrit-authority-preview", other) });
  try {
    await withActionsFiles(unpinned, async () => {
      const { runner } = await deployMain(["preview", "--pr", "7", "--dry-run"], {}, unpinned);
      assert.deepEqual(runner.log, []);
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /not deployed \(.*not a pinned preview database/);
    });
  } finally {
    rmSync(unpinned, { recursive: true, force: true });
  }
  // Happy path: the pinned pair deploys and migrates only the preview database.
  const ok = tree({ "services/authority/wrangler.toml": previewOnlyD1("spendwrit-authority-preview", PREVIEW_D1_ID) });
  try {
    await withActionsFiles(ok, async () => {
      const { runner } = await deployMain(["preview", "--pr", "7", "--dry-run"], {}, ok);
      assert.deepEqual(runner.log.map((l) => l.args.join(" ")), [
        "d1 migrations apply spendwrit-authority-preview --remote --config wrangler.toml --env preview",
        "deploy --config wrangler.toml --env preview"
      ]);
    });
  } finally {
    rmSync(ok, { recursive: true, force: true });
  }
});

test("pushPreviewSecrets refuses names outside the allowlist and unsafe previews", () => {
  const runner = makeRunner({ dryRun: true });
  const w = { dir: "services/x", config: "wrangler.toml", preview: { ok: true }, previewSecrets: ["STRIPE_SECRET_KEY"] };
  assert.throws(() => pushPreviewSecrets(runner, "/r", w, { STRIPE_SECRET_KEY: "v" }), /not in the preview allowlist/);
  assert.deepEqual(pushPreviewSecrets(runner, "/r", { ...w, preview: { ok: false }, previewSecrets: ["SESSION_HMAC_KEY"] }, { SESSION_HMAC_KEY: "v" }), []);
  assert.equal(runner.log.length, 0);
});

test("runner: input goes to the child's stdin and is never logged", () => {
  const runner = makeRunner();
  const res = runner.run(process.execPath, ["-e", "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(String(d.length)))"], { input: "synthetic-secret", capture: true });
  assert.equal(res.stdout, "16");
  assert.equal(runner.log[0].stdin, true);
  assert.ok(!JSON.stringify(runner.log).includes("synthetic-secret"));
});

test("runner: targets.json secret names never reach a child's env; the secret goes only on stdin to secret put", () => {
  const names = secretNamesOf(JSON.parse(REAL_TARGETS));
  for (const n of ["SESSION_HMAC_KEY", "STRIPE_SECRET_KEY", "STRIPE_SIM_ACQUIRER_KEY", "LLM_DEFAULT_BASE_URL"]) assert.ok(names.has(n), n);
  // The default strip list is this repository's targets.json.
  assert.deepEqual([...makeRunner({ dryRun: true }).stripNames].sort(), [...names].sort());

  const printEnv = ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"];
  const saved = { SESSION_HMAC_KEY: process.env.SESSION_HMAC_KEY, STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY };
  process.env.SESSION_HMAC_KEY = "synthetic-hmac";
  process.env.STRIPE_SECRET_KEY = "synthetic-stripe";
  try {
    const runner = makeRunner();
    const inherited = JSON.parse(runner.run(process.execPath, printEnv, { capture: true }).stdout);
    assert.ok(!inherited.includes("SESSION_HMAC_KEY") && !inherited.includes("STRIPE_SECRET_KEY"));
    assert.ok(inherited.includes("PATH"));
    // Not via `env` or `cleanEnv` either.
    const added = JSON.parse(runner.run(process.execPath, printEnv, { capture: true, env: { SESSION_HMAC_KEY: "x", SPENDWRIT_DEPLOY: "preview" } }).stdout);
    assert.ok(!added.includes("SESSION_HMAC_KEY") && added.includes("SPENDWRIT_DEPLOY"));
    const clean = JSON.parse(runner.run(process.execPath, printEnv, { capture: true, cleanEnv: { PATH: process.env.PATH, JEV_API_KEY: "x" } }).stdout);
    assert.ok(!clean.includes("JEV_API_KEY"));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  // pushPreviewSecrets: the value goes only as stdin input to `wrangler secret put`.
  const runner = makeRunner({ dryRun: true });
  const calls = [];
  const spy = { ...runner, run: (cmd, args, opts) => (calls.push({ args, opts }), runner.run(cmd, args, opts)) };
  const w = { dir: "services/x", config: "wrangler.toml", preview: { ok: true }, previewSecrets: ["SESSION_HMAC_KEY"] };
  pushPreviewSecrets(spy, "/r", w, { SESSION_HMAC_KEY: "synthetic-hmac" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 3), ["secret", "put", "SESSION_HMAC_KEY"]);
  assert.equal(calls[0].opts.input, "synthetic-hmac");
  assert.equal(calls[0].opts.env, undefined);
  assert.ok(!JSON.stringify(runner.log).includes("synthetic-hmac"));
});

const BUYER_TOML = readFileSync(new URL("../../../sites/buyer/wrangler.toml", import.meta.url), "utf8");
const LLM_BUDGET_TOML = readFileSync(new URL("../../../services/llm-budget/wrangler.toml", import.meta.url), "utf8");

test("buyer wrangler.toml: AUTHORITY binds spendwrit-authority in production and spendwrit-authority-preview in previews", () => {
  const cfg = parseToml(BUYER_TOML);
  assert.deepEqual(cfg.services, [{ binding: "AUTHORITY", service: "spendwrit-authority" }]);
  assert.deepEqual(cfg.env.preview.services, [{ binding: "AUTHORITY", service: "spendwrit-authority-preview" }]);
  assert.equal(cfg.env.production, undefined, "production uses the top level");
  assert.deepEqual(pagesServiceSafety(cfg, "production", PROD_WORKERS), { ok: true, reason: null });
  assert.deepEqual(pagesServiceSafety(cfg, "preview", PROD_WORKERS, new Set(["spendwrit-authority-preview", "spendwrit-llm-budget-preview"])), { ok: true, reason: null });
  assert.match(pagesServiceSafety(cfg, "preview", PROD_WORKERS, new Set(["spendwrit-authority-preview"])).reason, /LLM_BUDGET -> spendwrit-llm-budget-preview names a Worker this preview does not deploy/);
  // services is non-inheritable in Pages: [env.preview] overriding it must also redeclare every
  // other non-inheritable key the top level has, or wrangler refuses the deploy. The buyer config
  // has only vars and durable_objects besides services, each declared again under [env.preview].
  const NON_INHERITABLE = ["services", "vars", "d1_databases", "durable_objects", "hyperdrive", "kv_namespaces", "queues", "r2_buckets", "vectorize", "analytics_engine_datasets", "ai"];
  assert.deepEqual(NON_INHERITABLE.filter((k) => cfg[k] !== undefined), ["services", "vars", "durable_objects"]);
  for (const k of NON_INHERITABLE) if (cfg[k] !== undefined) assert.notEqual(cfg.env.preview[k], undefined, `top-level ${k} needs an [env.preview] copy`);
  for (const k of NON_INHERITABLE) if (cfg.env.preview[k] !== undefined) assert.notEqual(cfg[k], undefined, `[env.preview] ${k} without a top-level one`);
});

test("buyer wrangler.toml: LLM_BUDGET binds the spendwrit-llm-budget Durable Object in production and its -preview in previews", () => {
  const cfg = parseToml(BUYER_TOML);
  assert.deepEqual(cfg.durable_objects, { bindings: [{ name: "LLM_BUDGET", class_name: "LlmBudget", script_name: "spendwrit-llm-budget" }] });
  assert.deepEqual(cfg.env.preview.durable_objects, { bindings: [{ name: "LLM_BUDGET", class_name: "LlmBudget", script_name: "spendwrit-llm-budget-preview" }] });
  // Same per-call limits in both environments; the model only in production (previews have no
  // key, no model and a $0 budget, so they never spend).
  const LIMITS = { LLM_MAX_TOKENS: "1024", LLM_CALL_RESERVE_MICROS: "135000", LLM_PRICE_INPUT_MICROS_PER_MTOK: "500000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2500000" };
  assert.deepEqual(cfg.vars, { LLM_DEFAULT_MODEL: "anthropic/claude-haiku-5.5", ...LIMITS });
  assert.deepEqual(cfg.env.preview.vars, LIMITS);
  for (const vars of [cfg.vars, cfg.env.preview.vars]) for (const n of ["LLM_DEFAULT_KEY", "LLM_DEFAULT_BASE_URL"]) assert.equal(vars[n], undefined, `${n} is a Pages secret, never a plain var`);
  assert.ok(PROD_WORKERS.has("spendwrit-llm-budget"), "the host Worker is a production Worker in targets.json");
});

test("LLM_DEFAULT_MODEL lives only in sites/buyer/wrangler.toml [vars]: nothing in .github reads or pushes it", () => {
  const root = new URL("../../", import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ya?ml|mjs|js|json|sh)$/.test(e.name) && !p.includes(`${path.sep}test${path.sep}`)) files.push(p);
    }
  };
  walk(fileURLToPath(root));
  assert.ok(files.some((f) => f.endsWith("deploy-production.yml")), "the walk saw the workflows");
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assert.ok(!/vars\.LLM_DEFAULT_MODEL/.test(text), `${f} reads the GitHub variable LLM_DEFAULT_MODEL`);
    assert.ok(!/LLM_DEFAULT_MODEL/.test(text), `${f} names LLM_DEFAULT_MODEL`);
  }
  const t = JSON.parse(REAL_TARGETS);
  for (const x of [...t.pages, ...t.workers]) for (const k of ["runtimeSecrets", "previewSecrets"]) assert.ok(!(x[k] ?? []).includes("LLM_DEFAULT_MODEL"), `${x.id ?? x.name} ${k}`);
});

test("spendwrit-llm-budget wrangler.toml: hosts LlmBudget, no URL, its own -preview with a $0 budget", () => {
  const cfg = parseToml(LLM_BUDGET_TOML);
  assert.equal(cfg.name, "spendwrit-llm-budget");
  assert.equal(cfg.main, "src/index.ts");
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, false);
  assert.equal(cfg.routes, undefined);
  assert.equal(cfg.route, undefined);
  assert.deepEqual(cfg.migrations, [{ tag: "v1", new_sqlite_classes: ["LlmBudget"] }]);
  assert.deepEqual(cfg.vars, { LLM_BUDGET_TOTAL_MICROS: "25000000", LLM_BUDGET_RESERVE_MICROS: "10000000", LLM_RESERVE_OPENS_AT: "2027-01-10T08:00:00Z", LLM_VISITOR_DAILY_CALLS: "200", LLM_VISITOR_DAILY_MICROS: "1000000", LLM_GLOBAL_CALLS_PER_MINUTE: "60" });
  assert.equal(cfg.env.preview.name, "spendwrit-llm-budget-preview");
  assert.equal(cfg.env.preview.workers_dev, false);
  assert.equal(cfg.env.preview.preview_urls, false);
  assert.equal(cfg.env.preview.vars.LLM_BUDGET_TOTAL_MICROS, "0");
  assert.equal(cfg.env.preview.vars.LLM_VISITOR_DAILY_CALLS, "0");
  assert.equal(cfg.env.preview.vars.LLM_VISITOR_DAILY_MICROS, "0");
  assert.deepEqual(previewSafety(cfg, PROD_WORKERS), { ok: true, reason: null });
  const w = JSON.parse(REAL_TARGETS).workers.find((x) => x.name === "spendwrit-llm-budget");
  assert.deepEqual(w, { name: "spendwrit-llm-budget", sources: [{ dir: "services/llm-budget", config: "wrangler.toml" }], runtimeSecrets: [], keys: [] }, "no secrets, no keys, no preview secrets");
});

test("Pages Durable Object bindings: script_name follows the service-binding rules, fail closed", () => {
  const dobj = (script_name, extra = {}) => ({ bindings: [{ name: "LLM_BUDGET", class_name: "LlmBudget", script_name, ...extra }] });
  const check = (cfg, mode, pw) => pagesServiceSafety(cfg, mode, PROD_WORKERS, pw);
  const PW = new Set(["spendwrit-llm-budget-preview"]);
  // the real shape
  assert.equal(check({ durable_objects: dobj("spendwrit-llm-budget"), env: { preview: { durable_objects: dobj("spendwrit-llm-budget-preview") } } }, "production").ok, true);
  assert.equal(check({ durable_objects: dobj("spendwrit-llm-budget"), env: { preview: { durable_objects: dobj("spendwrit-llm-budget-preview") } } }, "preview", PW).ok, true);
  // production: never a -preview Worker, only production Workers from targets.json
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget-preview") }, "production").reason, /production Durable Object binding LLM_BUDGET -> spendwrit-llm-budget-preview names a -preview Worker/);
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget"), env: { production: { durable_objects: dobj("spendwrit-llm-budget-preview") } } }, "production").reason, /-preview Worker/);
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget-preview"), env: { production: { durable_objects: dobj("spendwrit-llm-budget") } } }, "production").reason, /-preview Worker/);
  assert.match(check({ durable_objects: dobj("someone-else") }, "production").reason, /not a production Worker in targets\.json/);
  // preview: an inherited top-level binding, a production Worker, a stranger, or one not deployed
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget") }, "preview").reason, /top-level Durable Object bindings would apply to previews too/);
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget"), env: { preview: { durable_objects: dobj("spendwrit-llm-budget") } } }, "preview").reason, /must name <production Worker>-preview/);
  assert.match(check({ env: { preview: { durable_objects: dobj("other-preview") } } }, "preview").reason, /must name <production Worker>-preview/);
  assert.match(check({ env: { preview: { durable_objects: dobj("spendwrit-llm-budget-preview") } } }, "preview", new Set()).reason, /does not deploy/);
  assert.equal(check({ durable_objects: dobj("spendwrit-llm-budget"), env: { preview: { durable_objects: { bindings: [] } } } }, "preview").ok, true, "an empty override binds nothing");
  // services and Durable Objects are checked independently: a safe one never excuses the other
  assert.match(check({ services: [{ binding: "AUTHORITY", service: "spendwrit-authority" }], durable_objects: dobj("spendwrit-llm-budget-preview") }, "production").reason, /Durable Object binding/);
  assert.match(check({ env: { preview: { services: [{ binding: "AUTHORITY", service: "spendwrit-authority-preview" }] } }, durable_objects: dobj("spendwrit-llm-budget") }, "preview", new Set(["spendwrit-authority-preview"])).reason, /would apply to previews too/);
  // malformed: fail closed
  assert.match(check({ durable_objects: [] }, "production").reason, /durable_objects is not a table/);
  assert.match(check({ durable_objects: { bindings: { name: "LLM_BUDGET" } } }, "production").reason, /bindings is not a list/);
  assert.match(check({ durable_objects: { bindings: [{ name: "LLM_BUDGET", script_name: "spendwrit-llm-budget" }] } }, "production").reason, /without a name and class_name/);
  for (const mode of ["production", "preview"]) {
    assert.match(check({ durable_objects: { bindings: [{ name: "LLM_BUDGET", class_name: "LlmBudget" }] } }, mode).reason, /no script_name; a Pages project can't host the class/);
    assert.match(check({ env: { preview: { durable_objects: { bindings: [{ name: "LLM_BUDGET", class_name: "LlmBudget", script_name: "" }] } } } }, mode).reason, /no script_name/);
  }
  assert.match(check({ env: { preview: { durable_objects: dobj("spendwrit-llm-budget-preview", { environment: "x" }) } } }, "preview", PW).reason, /environment/);
  assert.match(check({ durable_objects: dobj("spendwrit-llm-budget") }, "staging").reason, /unknown deploy mode/);
});

test("deploy: production and preview refuse a buyer whose LLM_BUDGET points the wrong way, before anything deploys", async () => {
  const dir = tree({ "sites/buyer/wrangler.toml": BUYER_TOML, "services/authority/wrangler.toml": "[env.preview]\n", "services/llm-budget/wrangler.toml": LLM_BUDGET_TOML });
  try {
    const out = path.join(dir, "prebuilt");
    mkdirSync(path.join(out, "buyer"), { recursive: true });
    await withActionsFiles(dir, async () => {
      const { runner } = await deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], {}, dir);
      const cmds = runner.log.map((l) => `${l.cwd ?? ""} ${l.args.join(" ")}`);
      const budget = cmds.findIndex((c) => c.includes("services/llm-budget") && c.includes("deploy --config wrangler.toml --env preview"));
      const pages = cmds.findIndex((c) => c.includes("pages deploy"));
      assert.ok(budget >= 0 && pages > budget, "the -preview budget Worker deploys before the Pages site");
    });
    writeFileSync(path.join(dir, "sites/buyer/wrangler.toml"), BUYER_TOML.replace('script_name = "spendwrit-llm-budget-preview"', 'script_name = "spendwrit-llm-budget"'));
    await withActionsFiles(dir, async () => {
      const r = await deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], {}, dir).then(() => null, (e) => e);
      assert.match(String(r?.message), /refusing to deploy buyer \(preview\).*Durable Object binding LLM_BUDGET -> spendwrit-llm-budget must name <production Worker>-preview/);
    });
    writeFileSync(path.join(dir, "sites/buyer/wrangler.toml"), BUYER_TOML.replace('script_name = "spendwrit-llm-budget"\n', 'script_name = "spendwrit-llm-budget-preview"\n'));
    await withActionsFiles(dir, async () => {
      for (const phase of [["--phase", "workers"], ["--phase", "pages", "--prebuilt", out]]) {
        await assert.rejects(() => deployMain(["production", ...phase, "--dry-run"], {}, dir), /refusing to deploy buyer \(production\).*Durable Object binding LLM_BUDGET -> spendwrit-llm-budget-preview names a -preview Worker/);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pages service bindings: production never binds a -preview Worker, previews bind only <production Worker>-preview", () => {
  const svc = (service, binding = "AUTHORITY") => [{ binding, service }];
  const check = (cfg, mode, pw) => pagesServiceSafety(cfg, mode, PROD_WORKERS, pw);
  // no bindings at all: fine in both modes
  assert.equal(check({}, "production").ok, true);
  assert.equal(check({}, "preview").ok, true);
  // production
  assert.match(check({ services: svc("spendwrit-authority-preview") }, "production").reason, /names a -preview Worker/);
  assert.match(check({ services: svc("spendwrit-authority"), env: { production: { services: svc("spendwrit-authority-preview") } } }, "production").reason, /-preview Worker/);
  assert.match(check({ services: svc("spendwrit-authority-preview"), env: { production: { services: svc("spendwrit-authority") } } }, "production").reason, /-preview Worker/, "a -preview name anywhere production reads is refused");
  assert.match(check({ services: svc("someone-else") }, "production").reason, /not a production Worker in targets\.json/);
  assert.equal(check({ services: svc("spendwrit-authority"), env: { preview: { services: svc("spendwrit-authority-preview") } } }, "production").ok, true);
  // preview
  assert.match(check({ services: svc("spendwrit-authority") }, "preview").reason, /would apply to previews too/, "an inherited top-level binding reaches production");
  assert.match(check({ services: svc("spendwrit-authority"), env: { preview: { services: svc("spendwrit-authority") } } }, "preview").reason, /must name <production Worker>-preview/);
  assert.match(check({ env: { preview: { services: svc("other-preview") } } }, "preview").reason, /must name <production Worker>-preview/);
  assert.match(check({ env: { preview: { services: svc("spendwrit-authority-preview") } } }, "preview", new Set()).reason, /does not deploy/);
  assert.equal(check({ services: svc("spendwrit-authority"), env: { preview: { services: [] } } }, "preview").ok, true, "an empty override binds nothing");
  // malformed: fail closed
  assert.match(check({ services: { binding: "A", service: "spendwrit-authority" } }, "production").reason, /not a list/);
  assert.match(check({ services: [{ binding: "A" }] }, "production").reason, /without a binding and service/);
  assert.match(check({ env: { preview: { services: [{ binding: "A", service: "spendwrit-authority-preview", environment: "x" }] } } }, "preview").reason, /environment/);
  assert.match(check({}, "staging").reason, /unknown deploy mode/);
});

test("pagesServiceSafetyOfDir: unreadable or duplicate configs are refused; no config is fine", () => {
  const dir = tree({ "a/wrangler.toml": "services = [", "b/wrangler.toml": "", "b/wrangler.json": "{}", "c/x": "" });
  try {
    assert.match(pagesServiceSafetyOfDir(path.join(dir, "a"), "production", PROD_WORKERS).reason, /could not be read/);
    assert.match(pagesServiceSafetyOfDir(path.join(dir, "b"), "preview", PROD_WORKERS).reason, /more than one wrangler config/);
    assert.equal(pagesServiceSafetyOfDir(path.join(dir, "c"), "production", PROD_WORKERS).ok, true);
    assert.throws(() => assertPagesServices(dir, [{ id: "x", source: { dir: "a" } }], "production", PROD_WORKERS), /refusing to deploy x \(production\): a: wrangler\.toml could not be read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const EVIL_PAGES = JSON.stringify({ name: "x", pages_build_output_dir: "dist", services: [{ binding: "AUTHORITY", service: "evil-preview" }] });
const REDIRECT = (configPath) => JSON.stringify({ configPath });

test("pagesServiceSafetyOfDir: a wrangler redirected config in the site dir or any parent is refused (review of PR 30)", () => {
  // The reviewer's case: sites/buyer/wrangler.toml is safe, but .wrangler/deploy/config.json points
  // wrangler at evil.json, which binds a -preview Worker in production.
  const dir = tree({ "sites/buyer/wrangler.toml": BUYER_TOML, "sites/buyer/evil.json": EVIL_PAGES, "sites/buyer/.wrangler/deploy/config.json": REDIRECT("../../evil.json") });
  const site = path.join(dir, "sites/buyer");
  try {
    for (const mode of ["production", "preview"]) assert.match(pagesServiceSafetyOfDir(site, mode, PROD_WORKERS, new Set(["spendwrit-authority-preview"])).reason, /redirected config \(\.wrangler\/deploy\/config\.json\)/);
    // in a parent (here the repo root) instead
    rmSync(path.join(site, ".wrangler"), { recursive: true });
    assert.equal(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).ok, true, "without the redirect the real buyer config passes");
    mkdirSync(path.join(dir, ".wrangler/deploy"), { recursive: true });
    writeFileSync(path.join(dir, ".wrangler/deploy/config.json"), REDIRECT("../../sites/buyer/evil.json"));
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /redirected config \(\.\.\/\.\.\/\.wrangler\/deploy\/config\.json\)/);
    // fail closed on anything at that path, even a broken file or a directory
    writeFileSync(path.join(dir, ".wrangler/deploy/config.json"), "not json");
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /redirected config/);
    rmSync(path.join(dir, ".wrangler"), { recursive: true });
    mkdirSync(path.join(site, ".wrangler/deploy/config.json"), { recursive: true });
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /redirected config/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy refuses a redirected config before anything deploys, in both modes and both production phases", async () => {
  const dir = tree({
    "sites/buyer/wrangler.toml": BUYER_TOML,
    "sites/buyer/evil.json": EVIL_PAGES,
    "sites/buyer/.wrangler/deploy/config.json": REDIRECT("../../evil.json"),
    "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n[env.preview]\n'
  });
  try {
    await withActionsFiles(dir, async () => {
      const out = path.join(dir, "prebuilt");
      mkdirSync(path.join(out, "buyer"), { recursive: true });
      await assert.rejects(() => deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], {}, dir), /refusing to deploy buyer \(preview\).*redirected config/);
      await assert.rejects(() => deployMain(["production", "--phase", "workers", "--dry-run"], {}, dir), /refusing to deploy buyer \(production\).*redirected config/);
      await assert.rejects(() => deployMain(["production", "--phase", "pages", "--prebuilt", out, "--dry-run"], {}, dir), /redirected config/);
      const runner = makeRunner({ dryRun: true, strip: new Set() });
      assert.throws(() => deployPages(runner, dir, { id: "buyer", project: "spendwrit-buyer", source: { dir: "sites/buyer" } }, { branch: "main", mode: "production", prebuilt: out, productionWorkers: PROD_WORKERS }), /redirected config/);
      assert.equal(runner.log.length, 0, "nothing ran");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy refuses a redirected config anywhere in the prebuilt output", async () => {
  const dir = tree({ "sites/buyer/wrangler.toml": BUYER_TOML, "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n[env.preview]\n', "services/llm-budget/wrangler.toml": LLM_BUDGET_TOML });
  try {
    const out = path.join(dir, "prebuilt");
    mkdirSync(path.join(out, "buyer/assets/.wrangler/deploy"), { recursive: true });
    assert.doesNotThrow(() => assertNoRedirectedConfig(out));
    writeFileSync(path.join(out, "buyer/assets/.wrangler/deploy/config.json"), REDIRECT("../../../../../sites/buyer/evil.json"));
    assert.throws(() => assertNoRedirectedConfig(out), /prebuilt output contains a wrangler redirected config.*buyer\/assets\/\.wrangler\/deploy\/config\.json/);
    await withActionsFiles(dir, async () => {
      // preview: refused before the authority Worker deploys, not halfway through
      await assert.rejects(() => deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], {}, dir), /prebuilt output contains/);
      await assert.rejects(() => deployMain(["production", "--phase", "pages", "--prebuilt", out, "--dry-run"], {}, dir), /prebuilt output contains/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pagesServiceSafetyOfDir checks a parent-directory config exactly as wrangler picks it", () => {
  const evilToml = '[[services]]\nbinding = "AUTHORITY"\nservice = "evil-preview"\n';
  // a site with no config of its own picks up the repo root's
  const dir = tree({ "wrangler.toml": evilToml, "sites/buyer/x": "" });
  const site = path.join(dir, "sites/buyer");
  try {
    assert.equal(pagesConfigFor(site), path.join(dir, "wrangler.toml"));
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /parent-directory config \.\.\/\.\.\/wrangler\.toml: production service binding AUTHORITY -> evil-preview/);
    writeFileSync(path.join(dir, "wrangler.toml"), "services = [");
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /parent-directory config \.\.\/\.\.\/wrangler\.toml could not be read/);
    writeFileSync(path.join(dir, "wrangler.toml"), '[[services]]\nbinding = "AUTHORITY"\nservice = "spendwrit-authority"\n');
    assert.equal(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).ok, true, "a safe parent config is fine");
    assert.match(pagesServiceSafetyOfDir(site, "preview", PROD_WORKERS).reason, /would apply to previews too/);
    // wrangler tries wrangler.json up the whole tree before wrangler.toml: a parent wrangler.json
    // wins over the site's own wrangler.toml, so that is the one checked
    rmSync(path.join(dir, "wrangler.toml"));
    writeFileSync(path.join(site, "wrangler.toml"), BUYER_TOML);
    writeFileSync(path.join(dir, "sites/wrangler.json"), EVIL_PAGES);
    assert.equal(pagesConfigFor(site), path.join(dir, "sites/wrangler.json"));
    assert.match(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).reason, /parent-directory config \.\.\/wrangler\.json: .*evil-preview/);
    rmSync(path.join(dir, "sites/wrangler.json"));
    assert.equal(pagesConfigFor(site), path.join(site, "wrangler.toml"));
    assert.equal(pagesServiceSafetyOfDir(site, "production", PROD_WORKERS).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every Worker wrangler command passes an explicit --config, so wrangler never follows a redirect", async () => {
  const dir = tree({ "services/authority/wrangler.toml": D1_WORKER, "services/authority/.wrangler/deploy/config.json": REDIRECT("../../evil.toml") });
  try {
    await withActionsFiles(dir, async () => {
      for (const argv of [["production", "--phase", "workers", "--dry-run"], ["preview", "--pr", "7", "--dry-run"]]) {
        const { runner } = await deployMain(argv, { SESSION_HMAC_KEY: "synthetic-test-value" }, dir);
        const wrangler = runner.log.filter((l) => path.basename(l.cmd) === "wrangler");
        assert.ok(wrangler.length > 0);
        for (const l of wrangler) assert.ok(l.args.includes("--config"), `${l.args.join(" ")} has --config`);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buyer with AUTHORITY: preview deploys the authority Worker before the Pages site; refused if the authority preview is not deployed", async () => {
  const dir = tree({ "sites/buyer/wrangler.toml": BUYER_TOML, "services/authority/wrangler.toml": "[env.preview]\n", "services/llm-budget/wrangler.toml": LLM_BUDGET_TOML });
  try {
    await withActionsFiles(dir, async () => {
      const out = path.join(dir, "prebuilt");
      mkdirSync(path.join(out, "buyer"), { recursive: true });
      const { runner } = await deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], {}, dir);
      const cmds = runner.log.map((l) => l.args.join(" "));
      const worker = cmds.indexOf("deploy --config wrangler.toml --env preview");
      const pages = cmds.findIndex((c) => c.startsWith("pages deploy"));
      assert.ok(worker >= 0 && pages > worker, "Workers deploy before Pages in previews");
    });
    // authority preview refused (shares production data): nothing deploys at all
    writeFileSync(path.join(dir, "services/authority/wrangler.toml"), '[[kv_namespaces]]\nbinding = "KV"\nid = "p"\n[env.preview]\n[[env.preview.kv_namespaces]]\nbinding = "KV"\nid = "p"\n');
    await withActionsFiles(dir, async () => {
      await assert.rejects(() => deployMain(["preview", "--pr", "7", "--prebuilt", path.join(dir, "prebuilt"), "--dry-run"], {}, dir), /refusing to deploy buyer \(preview\).*does not deploy/);
    });
    // a preview binding to the production authority: refused before anything deploys
    writeFileSync(path.join(dir, "services/authority/wrangler.toml"), "[env.preview]\n");
    writeFileSync(path.join(dir, "sites/buyer/wrangler.toml"), BUYER_TOML.replace('service = "spendwrit-authority-preview"', 'service = "spendwrit-authority"'));
    await withActionsFiles(dir, async () => {
      await assert.rejects(() => deployMain(["preview", "--pr", "7", "--prebuilt", path.join(dir, "prebuilt"), "--dry-run"], {}, dir), /must name <production Worker>-preview/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buyer with AUTHORITY: production phases accept spendwrit-authority and refuse a -preview binding in either phase", async () => {
  const dir = tree({ "sites/buyer/wrangler.toml": BUYER_TOML, "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n' });
  try {
    await withActionsFiles(dir, async () => {
      const out = path.join(dir, "prebuilt");
      mkdirSync(path.join(out, "buyer"), { recursive: true });
      const w = await deployMain(["production", "--phase", "workers", "--dry-run"], {}, dir);
      assert.deepEqual(w.runner.log.map((l) => l.args.join(" ")), ["deploy --config wrangler.toml"]);
      const p = await deployMain(["production", "--phase", "pages", "--prebuilt", out, "--dry-run"], {}, dir);
      assert.ok(p.runner.log.some((l) => l.args.join(" ").startsWith("pages deploy") && l.args.includes("spendwrit-buyer")));

      writeFileSync(path.join(dir, "sites/buyer/wrangler.toml"), BUYER_TOML.replace('service = "spendwrit-authority"\n', 'service = "spendwrit-authority-preview"\n'));
      await assert.rejects(() => deployMain(["production", "--phase", "workers", "--dry-run"], {}, dir), /refusing to deploy buyer \(production\).*-preview Worker/);
      await assert.rejects(() => deployMain(["production", "--phase", "pages", "--prebuilt", out, "--dry-run"], {}, dir), /-preview Worker/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production workflow deploys Workers before Pages", () => {
  const yml = readFileSync(new URL("../../workflows/deploy-production.yml", import.meta.url), "utf8");
  const workers = yml.indexOf("deploy.mjs production --phase workers");
  const pages = yml.indexOf("deploy.mjs production --phase pages");
  assert.ok(workers > 0 && pages > workers);
});

const WORKFLOW = readFileSync(new URL("../../workflows/deploy-production.yml", import.meta.url), "utf8");
const LLM_SECRETS = ["LLM_DEFAULT_KEY", "LLM_DEFAULT_BASE_URL"];

test("targets.json: the LLM site key goes to the buyer Pages project only, never the authority or a preview", () => {
  const t = JSON.parse(REAL_TARGETS);
  const buyer = t.pages.find((p) => p.id === "buyer");
  assert.deepEqual(buyer.runtimeSecrets, LLM_SECRETS);
  assert.deepEqual([...PAGES_SECRET_ALLOWLIST], LLM_SECRETS);
  for (const p of t.pages) {
    if (p.id !== "buyer") assert.equal(p.runtimeSecrets, undefined, `${p.id} gets no secrets`);
    assert.equal(p.previewSecrets, undefined, `${p.id} gets no preview secrets`);
  }
  // No Worker reads them: /llm/default runs in the buyer's Pages Function (sites/buyer/functions/llm/).
  for (const w of t.workers) for (const n of LLM_SECRETS) assert.ok(!(w.runtimeSecrets ?? []).includes(n), `${w.name} does not get ${n}`);
  for (const n of LLM_SECRETS) assert.ok(!PREVIEW_SECRET_ALLOWLIST.includes(n), `${n} is not allowed in previews`);
});

test("validateTargets refuses an LLM key in any preview and integration keys in a Pages project", () => {
  const t = JSON.parse(REAL_TARGETS);
  const withWorker = (patch) => ({ ...t, workers: t.workers.map((w) => (w.name === "spendwrit-authority" ? { ...w, ...patch } : w)) });
  const withBuyer = (patch) => ({ ...t, pages: t.pages.map((p) => (p.id === "buyer" ? { ...p, ...patch } : p)) });
  for (const n of LLM_SECRETS) {
    assert.throws(() => validateTargets(withWorker({ previewSecrets: ["SESSION_HMAC_KEY", n] })), /may never be pushed into a preview/);
    assert.throws(() => validateTargets(withBuyer({ previewSecrets: [n] })), /Pages previews get no secrets/);
  }
  assert.throws(() => validateTargets(withBuyer({ previewSecrets: [] })), /Pages previews get no secrets/);
  assert.throws(() => validateTargets(withBuyer({ runtimeSecrets: ["STRIPE_SECRET_KEY"] })), /may not be pushed into a Pages project/);
  assert.throws(() => validateTargets(withBuyer({ runtimeSecrets: "LLM_DEFAULT_KEY" })), /must be a list/);
  assert.throws(() => validateTargets(withBuyer({ runtimeSecrets: ["bad-name"] })), /bad secret name/);
});

test("pushPreviewSecrets refuses an LLM key even if it reached the list", () => {
  const runner = makeRunner({ dryRun: true });
  const w = { dir: "services/x", config: "wrangler.toml", preview: { ok: true } };
  for (const n of LLM_SECRETS) assert.throws(() => pushPreviewSecrets(runner, "/r", { ...w, previewSecrets: [n] }, { [n]: "synthetic" }), /no LLM key or router in any preview/);
  assert.equal(runner.log.length, 0);
});

test("secret-plan: worker lines and production-only Pages lines; LLM names are stripped from every child", async () => {
  const dir = tree({ "sites/buyer/public/index.html": "x", "sites/verifier/public/index.html": "x", "services/authority/wrangler.toml": 'name = "spendwrit-authority"\n' });
  const write = process.stdout.write;
  let printed = "";
  process.stdout.write = (chunk) => ((printed += chunk), true);
  let lines;
  try {
    ({ lines } = await deployMain(["secret-plan"], {}, dir));
  } finally {
    process.stdout.write = write;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(printed, `${lines.join("\n")}\n`);
  assert.deepEqual(lines.filter((l) => l.startsWith("pages ")), ["pages spendwrit-buyer LLM_DEFAULT_KEY", "pages spendwrit-buyer LLM_DEFAULT_BASE_URL"]);
  assert.ok(lines.includes("worker spendwrit-authority STRIPE_SECRET_KEY"));
  assert.ok(lines.every((l) => /^(worker|pages) [a-z0-9-]+ [A-Z][A-Z0-9_]*$/.test(l)), "three columns, names only");
  assert.ok(!lines.some((l) => l.includes("spendwrit-pv-")), "never a preview project");
  assert.ok(!lines.some((l) => l.startsWith("worker ") && l.includes(" LLM_")), "no worker gets the LLM key");
  const names = secretNamesOf(JSON.parse(REAL_TARGETS));
  for (const n of LLM_SECRETS) assert.ok(names.has(n), `${n} is stripped from child environments`);
});

test("production --phase pages-projects only creates missing projects; previews push no Pages secret", async () => {
  const dir = tree({ "sites/buyer/public/index.html": "x", "services/authority/wrangler.toml": "[env.preview]\n" });
  try {
    await withActionsFiles(dir, async () => {
      const { runner } = await deployMain(["production", "--phase", "pages-projects", "--dry-run"], {}, dir);
      assert.deepEqual(runner.log.map((l) => l.args.join(" ")), ["pages project list --json", "pages project create spendwrit-buyer --production-branch main"]);

      const out = path.join(dir, "prebuilt");
      mkdirSync(path.join(out, "buyer"), { recursive: true });
      const env = { LLM_DEFAULT_KEY: "synthetic-llm", LLM_DEFAULT_BASE_URL: "https://router.example.test/v1", SESSION_HMAC_KEY: "synthetic-hmac" };
      const preview = await deployMain(["preview", "--pr", "7", "--prebuilt", out, "--dry-run"], env, dir);
      const cmds = preview.runner.log.map((l) => l.args.join(" "));
      assert.ok(!cmds.some((c) => c.startsWith("pages secret")), "no Pages secret in a preview");
      assert.ok(!cmds.some((c) => c.includes("LLM_")), "no LLM name in any preview command");
      assert.ok(!JSON.stringify(preview.runner.log).includes("synthetic-llm"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await assert.rejects(() => deployMain(["production", "--phase", "nope", "--dry-run"], {}, tree({})), /workers\|pages-projects\|pages/);
});

test("deploy-production.yml: Pages secrets go to production only, on stdin, after the project exists and before the site deploys", () => {
  const putLines = WORKFLOW.split("\n").filter((l) => l.includes("pages secret put") && !l.trim().startsWith("#"));
  assert.equal(putLines.length, 1);
  assert.match(putLines[0], /printf '%s' "\$value" \| npx wrangler pages secret put "\$name" --project-name "\$target" --env production > \/dev\/null$/);
  assert.ok(!/--env preview/.test(WORKFLOW), "never a preview environment");
  const allowedPages = WORKFLOW.match(/allowed_pages=" ([A-Z0-9_ ]+) "/)[1].split(" ");
  assert.deepEqual(allowedPages, [...PAGES_SECRET_ALLOWLIST]);
  const allowedWorker = WORKFLOW.match(/allowed_worker=" ([A-Z0-9_ ]+) "/)[1].split(" ");
  for (const n of LLM_SECRETS) assert.ok(!allowedWorker.includes(n), `${n} is not a worker secret`);
  const t = JSON.parse(REAL_TARGETS);
  assert.deepEqual([...new Set(t.workers.flatMap((w) => w.runtimeSecrets ?? []))].sort(), [...allowedWorker].sort());
  const at = (s) => WORKFLOW.indexOf(s);
  assert.ok(at("--phase workers") < at("--phase pages-projects"));
  assert.ok(at("--phase pages-projects") < at("deploy.mjs secret-plan"));
  assert.ok(at("deploy.mjs secret-plan") < at("--phase pages --prebuilt"));
  // The preview workflow never sets a Pages secret or holds the LLM key.
  const previewWf = readFileSync(new URL("../../workflows/preview.yml", import.meta.url), "utf8");
  assert.ok(!previewWf.includes("pages secret"));
  assert.ok(!previewWf.includes("LLM_DEFAULT_KEY"));
});

test("deploy-production.yml: started by hand only, from main only, behind the production approval, with every check kept", () => {
  const block = (text, key) => text.match(new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, "m"))[1];
  const triggers = block(WORKFLOW, "on").split("\n").filter((l) => /^ {2}[^\s#]/.test(l));
  assert.deepEqual(triggers, ["  workflow_dispatch:"], "no push, schedule or other automatic trigger");
  const jobs = Object.fromEntries(
    block(WORKFLOW, "jobs").split(/^(?= {2}[A-Za-z0-9_-]+:)/m).filter((j) => j.trim()).map((j) => [j.match(/^ {2}([A-Za-z0-9_-]+):/)[1], j]),
  );
  assert.deepEqual(Object.keys(jobs), ["plan", "build", "deploy", "smoke", "tag", "on-failure"]);
  // Every job-level condition, exactly: none may let a job run after a skipped one.
  const conditions = Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, (job.match(/^ {4}["']?if["']?\s*:.*$/gm) ?? []).map((l) => l.trim())]));
  assert.deepEqual(conditions, {
    plan: ["if: github.ref == 'refs/heads/main'"],
    build: ["if: needs.plan.outputs.any == 'true'"],
    deploy: ["if: needs.plan.outputs.any == 'true'"],
    smoke: [],
    tag: [],
    "on-failure": ["if: failure()"],
  });
  // Each later job needs the one before, so a run from another branch skips them all.
  assert.match(jobs.build, /^ {4}needs: plan$/m);
  assert.match(jobs.deploy, /^ {4}needs: \[plan, build\]$/m);
  assert.match(jobs.deploy, /^ {4}environment: production$/m);
  assert.match(jobs.smoke, /^ {4}needs: deploy$/m);
  assert.match(jobs.tag, /^ {4}needs: smoke$/m);
  assert.ok(jobs.deploy.includes("deploy.mjs check-runtime-secrets"));
  assert.ok(jobs.smoke.includes("official-checker.sh") && jobs.smoke.includes("npm run test:conformance"));
});

test("workflows: the preview build gets the PR number through env (never inlined in run:); production builds with no PR", () => {
  const preview = readFileSync(new URL("../../workflows/preview.yml", import.meta.url), "utf8");
  const step = preview.slice(preview.indexOf("- name: Build sites (no secrets)"), preview.indexOf("- uses: actions/upload-artifact"));
  assert.match(step, /env:\n\s+PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}\n/);
  const run = step.slice(step.indexOf("run:"));
  assert.match(run, /^run: node \.github\/scripts\/deploy\.mjs build --mode preview --pr "\$PR_NUMBER" --out "\$RUNNER_TEMP\/site-builds"$/m);
  assert.ok(!run.includes("${{"), "no expression interpolation inside run:");
  const production = readFileSync(new URL("../../workflows/deploy-production.yml", import.meta.url), "utf8");
  assert.match(production, /run: node \.github\/scripts\/deploy\.mjs build --mode production --out "\$RUNNER_TEMP\/site-builds"\n/);
  assert.ok(!/build --mode production[^\n]*--pr/.test(production));
});

// Production on the "Simulated card network" (Chris, 25 Dec): explicit config, its own secret.
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SIM = "SIM_NETWORK_WEBHOOK_SECRET";
const GOOD_SIM = "synthetic-test-value-not-a-real-secret-0123456789";

test("production config: both Workers run the simulated card network explicitly; previews unchanged", () => {
  const authority = parseWranglerConfig(readFileSync(path.join(REPO_ROOT, "services/authority/wrangler.toml"), "utf8"), "wrangler.toml");
  const acquirer = parseWranglerConfig(readFileSync(path.join(REPO_ROOT, "services/sim-acquirer/wrangler.toml"), "utf8"), "wrangler.toml");
  assert.equal(authority.vars.CARD_NETWORK_MODE, "simulated");
  assert.equal(acquirer.vars.CARD_NETWORK_MODE, "simulated");
  assert.equal(authority.env.preview.vars.CARD_NETWORK_MODE, "simulated");
  assert.equal(acquirer.env.preview.vars.CARD_NETWORK_MODE, "simulated");
  assert.deepEqual(acquirer.services, [{ binding: "AUTHORITY", service: "spendwrit-authority" }]);
  assert.deepEqual(acquirer.env.preview.services, [{ binding: "AUTHORITY", service: "spendwrit-authority-preview" }]);
  for (const cfg of [authority, acquirer]) {
    assert.ok(!Object.hasOwn(cfg.vars, SIM), "no committed production value");
    assert.equal(cfg.env.preview.vars[SIM], PREVIEW_SIM_NETWORK_SECRET, "previews keep the public test value");
  }
  const t = loadTargets(REPO_ROOT);
  const preview = resolveTargets(t, REPO_ROOT).workers.find((w) => w.name === "spendwrit-sim-acquirer").preview;
  assert.equal(preview.ok, true, "the new production binding leaves the preview safe");
});

test("targets.json: SIM_NETWORK_WEBHOOK_SECRET goes to both Workers in production only; Stripe secrets stay", () => {
  const t = JSON.parse(REAL_TARGETS);
  const byName = (n) => t.workers.find((w) => w.name === n);
  assert.ok(byName("spendwrit-authority").runtimeSecrets.includes(SIM));
  assert.ok(byName("spendwrit-sim-acquirer").runtimeSecrets.includes(SIM));
  for (const s of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) assert.ok(byName("spendwrit-authority").runtimeSecrets.includes(s), `${s} stays`);
  assert.ok(byName("spendwrit-sim-acquirer").runtimeSecrets.includes("STRIPE_SIM_ACQUIRER_KEY"));
  for (const w of t.workers) if (!["spendwrit-authority", "spendwrit-sim-acquirer"].includes(w.name)) assert.ok(!w.runtimeSecrets.includes(SIM), `${w.name} gets no ${SIM}`);
  for (const w of t.workers) assert.ok(!(w.previewSecrets ?? []).includes(SIM), "never a preview secret");
  assert.ok(!PREVIEW_SECRET_ALLOWLIST.includes(SIM));
});

test("the deploy's preview value matches both Workers' PREVIEW_SIM_NETWORK_SECRET", () => {
  for (const file of ["services/authority/payments/src/network.ts", "services/sim-acquirer/src/simulated.ts"]) {
    const src = readFileSync(path.join(REPO_ROOT, file), "utf8");
    assert.ok(src.includes(`PREVIEW_SIM_NETWORK_SECRET = ${JSON.stringify(PREVIEW_SIM_NETWORK_SECRET)}`), file);
    assert.ok(src.includes(`MIN_SIM_NETWORK_SECRET_LENGTH = ${MIN_SIM_NETWORK_SECRET_LENGTH}`), file);
  }
});

const DECISION = "synthetic-decision-key";
test("checkRuntimeSecrets: the real production config needs a usable SIM_NETWORK_WEBHOOK_SECRET", () => {
  const workers = resolveTargets(loadTargets(REPO_ROOT), REPO_ROOT).workers;
  assert.throws(() => checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION }), /spendwrit-authority: production runs the simulated card network but SIM_NETWORK_WEBHOOK_SECRET is not set/);
  assert.throws(() => checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: "" }), /is not set/);
  assert.throws(() => checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: PREVIEW_SIM_NETWORK_SECRET }), /public preview test value/);
  assert.throws(() => checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: "x".repeat(MIN_SIM_NETWORK_SECRET_LENGTH - 1) }), /shorter than 32/);
  assert.throws(() => checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: GOOD_SIM, STRIPE_WEBHOOK_SECRET: GOOD_SIM }), /equals STRIPE_WEBHOOK_SECRET/);
  const notes = checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: GOOD_SIM, STRIPE_WEBHOOK_SECRET: "whsec_synthetic_other" });
  assert.deepEqual(notes.filter((n) => n.includes("card network")), [`- spendwrit-authority: simulated card network, ${SIM} present`, `- spendwrit-sim-acquirer: simulated card network, ${SIM} present`]);
  for (const n of notes) assert.ok(!n.includes(GOOD_SIM), "never prints the value");
  try {
    checkRuntimeSecrets(REPO_ROOT, workers, { JEV_API_KEY: DECISION, [SIM]: PREVIEW_SIM_NETWORK_SECRET });
  } catch (err) {
    assert.ok(!err.message.includes(PREVIEW_SIM_NETWORK_SECRET), "errors name the secret, never its value");
  }
});

test("checkRuntimeSecrets: the outside decision check never goes live without its key", () => {
  const run = (vars, runtimeSecrets, env) => {
    const dir = tree({ "services/authority/wrangler.toml": `name = "spendwrit-authority"\n[vars]\n${vars}\n` });
    try {
      return checkRuntimeSecrets(dir, [{ name: "spendwrit-authority", dir: "services/authority", config: "wrangler.toml", runtimeSecrets }], env);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const on = 'JEV_MODE = "live"';
  assert.throws(() => run(on, ["JEV_API_KEY"], {}), /JEV_API_KEY is not set/);
  assert.throws(() => run(on, ["JEV_API_KEY"], { JEV_API_KEY: "" }), /JEV_API_KEY is not set/);
  assert.throws(() => run(on, [], { JEV_API_KEY: DECISION }), /not in its runtimeSecrets/);
  assert.throws(() => run(`${on}\nJEV_API_KEY = "x"`, ["JEV_API_KEY"], { JEV_API_KEY: DECISION }), /must not be in production \[vars\]/);
  assert.throws(() => run(on, ["JEV_API_KEY"], { JEV_API_KEY: `${DECISION}\n` }), (err) => /line break/.test(err.message) && !err.message.includes(DECISION));
  assert.deepEqual(run(on, ["JEV_API_KEY"], { JEV_API_KEY: DECISION }), ["- spendwrit-authority: outside decision check on, JEV_API_KEY present"]);
  assert.deepEqual(run('JEV_MODE = "off"', ["JEV_API_KEY"], {}), []);
});

test("checkRuntimeSecrets: a committed value, or a simulated Worker without the runtime secret, is refused", () => {
  const sim = (extra = "") => `name = "spendwrit-sim-acquirer"\n[vars]\nDEPLOYMENT = "production"\nCARD_NETWORK_MODE = "simulated"\n${extra}`;
  const run = (toml, runtimeSecrets, env) => {
    const dir = tree({ "services/sim-acquirer/wrangler.toml": toml });
    try {
      return checkRuntimeSecrets(dir, [{ name: "spendwrit-sim-acquirer", dir: "services/sim-acquirer", config: "wrangler.toml", runtimeSecrets }], env);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.throws(() => run(sim(`${SIM} = "${GOOD_SIM}"\n`), [SIM], { [SIM]: GOOD_SIM }), /must not be in production \[vars\]/);
  assert.throws(() => run(sim(), ["STRIPE_SIM_ACQUIRER_KEY"], { [SIM]: GOOD_SIM }), /not in its runtimeSecrets/);
  assert.equal(run(sim(), [SIM], { [SIM]: GOOD_SIM }).length, 1);
  // Stripe mode needs no simulated secret, but a set one is still checked.
  const stripe = `name = "spendwrit-sim-acquirer"\n[vars]\nCARD_NETWORK_MODE = "stripe"\n`;
  assert.deepEqual(run(stripe, [SIM], {}), []);
  assert.throws(() => run(stripe, [SIM], { [SIM]: PREVIEW_SIM_NETWORK_SECRET }), /public preview test value/);
});

test("deploy-production.yml: every runtimeSecrets name is allowed and passed; secrets are checked before any Worker deploys", () => {
  const yml = readFileSync(new URL("../../workflows/deploy-production.yml", import.meta.url), "utf8");
  const push = yml.slice(yml.indexOf("- name: Push runtime secrets into workers"), yml.indexOf("- name: Deploy sites"));
  const allowed = push.match(/allowed_worker=" ([A-Z0-9_ ]+) "/)[1].split(" ");
  const names = new Set(JSON.parse(REAL_TARGETS).workers.flatMap((w) => w.runtimeSecrets));
  for (const n of names) {
    assert.ok(allowed.includes(n), `${n} in the allowlist`);
    assert.ok(push.includes(`          ${n}: \${{ secrets.${n}`), `${n} in the env block`);
  }
  const check = yml.indexOf("- name: Check runtime secrets");
  assert.ok(check > 0 && check < yml.indexOf("- name: Deploy workers"), "check runs before the Worker deploy");
  const keyFirst = yml.indexOf("- name: Push the outside decision check's key first");
  const step = yml.slice(check, keyFirst);
  assert.match(step, /run: node \.github\/scripts\/deploy\.mjs check-runtime-secrets\n/);
  assert.deepEqual([...step.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]), [SIM, "STRIPE_WEBHOOK_SECRET", "JEV_API_KEY"], "only the secrets it checks; no Cloudflare token");
  assert.ok(keyFirst > check && keyFirst < yml.indexOf("- name: Deploy workers"), "the outside check's key is there before the Worker that uses it");
  assert.match(yml.slice(keyFirst), /! grep -q '"JEV_API_KEY"' <<< "\$stored"; then\n/, "a Worker that has the key is left alone, so a rollback can't block the next deploy");
  assert.match(yml.slice(keyFirst), /^[^\n]*\n[\s\S]*?printf '%s' "\$JEV_API_KEY" \| npx wrangler secret put JEV_API_KEY --name spendwrit-authority > \/dev\/null\n/);
});

test("nonce ledger: its own Worker, deployed before every Worker that binds it, preview and production apart", () => {
  const { workers } = resolveTargets(loadTargets(REPO_ROOT), REPO_ROOT);
  const read = (w) => parseToml(readFileSync(path.join(REPO_ROOT, w.dir, w.config), "utf8"));
  const at = workers.findIndex((w) => w.name === "spendwrit-nonce-ledger");
  const ledger = read(workers[at]);
  assert.equal(ledger.name, "spendwrit-nonce-ledger");
  assert.equal(ledger.env.preview.name, "spendwrit-nonce-ledger-preview");
  let bound = 0;
  workers.forEach((w, i) => {
    const cfg = read(w);
    for (const [scope, host] of [[cfg, ledger.name], [cfg.env?.preview, ledger.env.preview.name]]) {
      for (const b of (scope?.durable_objects?.bindings ?? []).filter((x) => x.class_name === "NonceLedger")) {
        assert.equal(b.script_name, host, `${w.name} binds the ledger of its own environment`);
        assert.ok(at < i, `${w.name} is deployed after the ledger`);
        bound += 1;
      }
    }
  });
  assert.equal(bound, 8, "the authority and the three Supplier Kits, in production and in previews");
});

test("production Supplier Kits: one pinned public mandate key, the same in all three, and the one the buyer publishes", () => {
  const vars = ["a", "b", "c"].map((x) => parseToml(readFileSync(path.join(REPO_ROOT, `services/supplier-kit/wrangler.${x}.toml`), "utf8")));
  const pins = vars.map((cfg) => cfg.vars.AUTHORITY_MANDATE_JWKS);
  assert.equal(new Set(pins).size, 1);
  const { keys } = JSON.parse(pins[0]);
  assert.equal(keys.length, 1);
  assert.match(keys[0].kid, /^buyer-mandate-/);
  assert.deepEqual(Object.keys(keys[0]).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"], "public members only");
  for (const cfg of vars) {
    assert.deepEqual(cfg.services, [{ binding: "SIM_ACQUIRER", service: "spendwrit-sim-acquirer" }]);
    assert.equal(cfg.env.preview.vars.AUTHORITY_MANDATE_JWKS, undefined, "previews read their own PR's key");
  }
  const published = JSON.parse(readFileSync(path.join(REPO_ROOT, "sites/buyer/public/.well-known/jwks.json"), "utf8"));
  assert.deepEqual(published.keys.filter((k) => k.kid.startsWith("buyer-mandate-")), keys);
});

test("Jev live test: started by hand, main only, its own environment and key, and no other workflow has that key", () => {
  const dir = new URL("../../workflows/", import.meta.url);
  const yml = readFileSync(new URL("jev-live-test.yml", dir), "utf8");
  const triggers = yml.slice(yml.indexOf("\non:") + 4, yml.indexOf("\npermissions:")).split("\n").filter((l) => l.trim());
  assert.deepEqual(triggers, ["  workflow_dispatch:"]);
  assert.match(yml, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(yml, /^ {4}environment: jev-test$/m);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  assert.deepEqual(yml.match(/secrets\.\w+/g), ["secrets.JEV_TEST_KEY"]);
  for (const name of readdirSync(dir)) {
    if (name !== "jev-live-test.yml") assert.ok(!readFileSync(new URL(name, dir), "utf8").includes("JEV_TEST_KEY"), name);
  }
});

test("the outside decision check: previews have it off, and no workflow but the production deploy has its key", () => {
  const toml = readFileSync(new URL("../../../services/authority/wrangler.toml", import.meta.url), "utf8");
  const [production, preview, ...rest] = toml.match(/^JEV_MODE = .*$/gm);
  // Production can go back to "off" without touching this test.
  assert.match(production, /^JEV_MODE = "(live|off)"$/);
  assert.equal(preview, 'JEV_MODE = "off"');
  assert.deepEqual(rest, []);
  assert.ok(toml.indexOf("[env.preview]") < toml.lastIndexOf('JEV_MODE = "off"'));
  for (const w of JSON.parse(REAL_TARGETS).workers) assert.ok(!(w.previewSecrets ?? []).includes("JEV_API_KEY"), w.name);
  const dir = new URL("../../workflows/", import.meta.url);
  for (const name of readdirSync(dir)) {
    if (name !== "deploy-production.yml") assert.ok(!readFileSync(new URL(name, dir), "utf8").includes("secrets.JEV_API_KEY"), name);
  }
});
