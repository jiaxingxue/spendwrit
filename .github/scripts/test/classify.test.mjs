import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classify, summaryMarkdown, touchedPaths } from "../lib/classify.mjs";
import { canonical, dependencyNames, lockfileChanges, newDependencies, resolvedHost, workspaceNamesFrom } from "../lib/deps.mjs";
import { listPullFiles, contentsReader, MAX_PAGES } from "../classify-pr.mjs";

const PROTECTED = readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8");
const none = async () => null;

const pkg = (deps = {}, dev = {}, extra = {}) => JSON.stringify({ name: "x", dependencies: deps, devDependencies: dev, ...extra });

test("Tier A: unprotected paths, no label, no new dependency", async () => {
  const r = await classify({
    files: [{ filename: "docs/STATUS.md", status: "modified" }, { filename: "tests/e2e/a.spec.ts", status: "added" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: none,
    readHead: none,
    workspaceNames: new Set()
  });
  assert.equal(r.tier, "A");
  assert.deepEqual(r.reasons, []);
  assert.match(summaryMarkdown(r), /Tier A/);
});

test("Tier B: protected path, including the old name of a rename", async () => {
  const r = await classify({
    files: [{ filename: "packages/other/x.ts", previous_filename: "packages/mandates/x.ts", status: "renamed" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: none,
    readHead: none,
    workspaceNames: new Set()
  });
  assert.equal(r.tier, "B");
  assert.deepEqual(r.matched.map((x) => x.path), ["packages/mandates/x.ts"]);
});

test("Tier B: D1 migrations under services/<name>/migrations/", async () => {
  const r = await classify({
    files: [
      { filename: "services/authority/migrations/0002_add_table.sql", status: "added" },
      { filename: "services/authority/src/index.ts", status: "modified" }
    ],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: none,
    readHead: none,
    workspaceNames: new Set()
  });
  assert.equal(r.tier, "B");
  assert.deepEqual(r.matched.map((x) => x.path), ["services/authority/migrations/0002_add_table.sql"]);
});

test("Tier B: label tier-b", async () => {
  const r = await classify({ files: [{ filename: "README.md", status: "modified" }], labels: ["docs", "tier-b"], protectedPathsText: PROTECTED, readBase: none, readHead: none, workspaceNames: new Set() });
  assert.equal(r.tier, "B");
  assert.equal(r.label, true);
});

test("fail closed: missing or broken protected-paths.txt, incomplete file list", async () => {
  const base = { files: [{ filename: "README.md", status: "modified" }], labels: [], readBase: none, readHead: none, workspaceNames: new Set() };
  assert.equal((await classify({ ...base, protectedPathsText: null })).tier, "B");
  assert.equal((await classify({ ...base, protectedPathsText: "!x" })).tier, "B");
  assert.equal((await classify({ ...base, protectedPathsText: PROTECTED, incomplete: true })).tier, "B");
});

test("new dependency in a package.json is Tier B; version bump and lockfile-only are Tier A", async () => {
  const files = [{ filename: "packages/policy/package.json", status: "modified" }];
  const run = (baseText, headText, known = new Set()) =>
    classify({ files, labels: [], protectedPathsText: PROTECTED, readBase: async () => baseText, readHead: async () => headText, workspaceNames: known });

  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({ a: "1.0.0", evil: "1.0.0" }))).tier, "B");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({ a: "1.0.1" }))).tier, "A");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({}))).tier, "A", "removing is fine");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({}, { a: "1.0.0" }))).tier, "A", "moving between fields is fine");
  assert.equal((await run(pkg({}), pkg({ ajv: "8.20.0" }), new Set(["vitest"]))).tier, "B", "used elsewhere on main still counts as new for this file");
  assert.equal((await run(pkg({}), pkg({ "@spendwrit/contracts": "*" }), new Set(["@spendwrit/contracts"]))).tier, "A", "workspace package");
  assert.equal((await run(pkg({ a: "1" }), pkg({ a: "npm:evil@1" }))).tier, "B", "npm alias to a new name");
  assert.equal((await run(pkg({ a: "1" }), pkg({ a: "github:evil/repo" }))).tier, "B", "non-registry spec");
  assert.equal((await run(pkg({}), pkg({}, {}, { overrides: { lodash: "4.17.21" } }))).tier, "B", "override pulls in a name");
  assert.equal((await run(pkg({}), "{ not json")).tier, "B", "unparseable head");

});

test("package.json: any change to scripts, workspaces, overrides, resolutions, pnpm, dependenciesMeta or bin is Tier B", async () => {
  const files = [{ filename: "sites/buyer/package.json", status: "modified" }];
  const run = (baseExtra, headExtra) =>
    classify({ files, labels: [], protectedPathsText: PROTECTED, readBase: async () => pkg({}, {}, baseExtra), readHead: async () => pkg({}, {}, headExtra) });
  for (const [field, a, b] of [
    ["scripts", { build: "vite build" }, { build: "vite build && curl x" }],
    ["workspaces", ["packages/*"], ["packages/*", "evil/*"]],
    ["overrides", { a: "1" }, { a: "2" }],
    ["resolutions", undefined, { a: "1" }],
    ["pnpm", undefined, { overrides: {} }],
    ["dependenciesMeta", undefined, { a: { injected: true } }],
    ["bin", undefined, { x: "x.js" }]
  ]) {
    const r = await run(a === undefined ? {} : { [field]: a }, { [field]: b });
    assert.equal(r.tier, "B", field);
    assert.deepEqual(r.newDependencies[0].fields, [field]);
    assert.match(summaryMarkdown(r), new RegExp(field));
  }
  const reordered = await run({ scripts: { a: "1", b: "2" } }, { scripts: { b: "2", a: "1" } });
  assert.equal(reordered.tier, "A", "key order alone is not a change");
  assert.equal(canonical({ b: 1, a: [2, 1] }), canonical({ a: [2, 1], b: 1 }));
});

test("package.json the PR doesn't remove must be readable at head (fail closed)", async () => {
  for (const status of ["modified", "added", "renamed"]) {
    const r = await classify({
      files: [{ filename: "packages/p/package.json", status }],
      labels: [],
      protectedPathsText: PROTECTED,
      readBase: async () => pkg({ a: "1" }),
      readHead: none
    });
    assert.equal(r.tier, "B", status);
    assert.match(r.errors[0], /not readable at the head commit/);
  }
});

const lock = (packages) => JSON.stringify({ name: "x", lockfileVersion: 3, packages: { "": { name: "x" }, ...packages } });
const reg = (name, version, integrity = `sha512-${name}${version}`) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity });

test("lockfile: same packages and sources is Tier A; new package, new host or new integrity is Tier B", async () => {
  const base = lock({ "node_modules/a": reg("a", "1.0.0"), "node_modules/b": reg("b", "2.0.0") });
  const files = [{ filename: "package-lock.json", status: "modified" }];
  const run = (headText) => classify({ files, labels: [], protectedPathsText: PROTECTED, readBase: async () => base, readHead: async () => headText });

  assert.equal((await run(base)).tier, "A", "unchanged entries");
  assert.equal((await run(lock({ "node_modules/a": reg("a", "1.0.0") }))).tier, "A", "removing a package");
  assert.equal(
    (await run(lock({ "node_modules/a": reg("a", "1.0.0"), "node_modules/b": reg("b", "2.0.0"), "packages/new": { name: "@spendwrit/new" }, "node_modules/@spendwrit/new": { resolved: "packages/new", link: true } }))).tier,
    "A",
    "a workspace link is local code"
  );

  const added = await run(lock({ "node_modules/a": reg("a", "1.0.0"), "node_modules/b": reg("b", "2.0.0"), "node_modules/a/node_modules/evil": reg("evil", "1.0.0") }));
  assert.equal(added.tier, "B");
  assert.deepEqual(added.lockfiles[0].added, ["node_modules/a/node_modules/evil@1.0.0"]);

  const host = await run(lock({ "node_modules/a": { ...reg("a", "1.0.0"), resolved: "https://evil.example/a-1.0.0.tgz" }, "node_modules/b": reg("b", "2.0.0") }));
  assert.equal(host.tier, "B");
  assert.match(host.lockfiles[0].changed[0], /registry\.npmjs\.org -> https:\/\/evil\.example/);

  const integrity = await run(lock({ "node_modules/a": reg("a", "1.0.0", "sha512-other"), "node_modules/b": reg("b", "2.0.0") }));
  assert.equal(integrity.tier, "B");
  assert.match(integrity.lockfiles[0].changed[0], /integrity changed \(same version\)/);

  const bump = await run(lock({ "node_modules/a": reg("a", "1.0.1"), "node_modules/b": reg("b", "2.0.0") }));
  assert.equal(bump.tier, "B", "a version bump changes integrity");

  const badLink = await run(lock({ "node_modules/a": reg("a", "1.0.0"), "node_modules/b": reg("b", "2.0.0"), "node_modules/x": { resolved: "../../outside", link: true } }));
  assert.equal(badLink.tier, "B", "a link outside the repo");

  assert.equal((await run("{ nope")).tier, "B", "unparseable head");
  assert.equal((await run(JSON.stringify({ lockfileVersion: 1, dependencies: {} }))).tier, "B", "v1 lockfile");
  assert.equal((await run(null)).tier, "B", "unreadable head");

  const removed = await classify({ files: [{ filename: "package-lock.json", status: "removed" }], labels: [], protectedPathsText: PROTECTED, readBase: none, readHead: none });
  assert.equal(removed.tier, "A");
  const fresh = await classify({ files: [{ filename: "services/x/package-lock.json", status: "added" }], labels: [], protectedPathsText: PROTECTED, readBase: none, readHead: async () => base });
  assert.equal(fresh.tier, "B", "a new lockfile adds every package");
});

test("lockfile helpers", () => {
  assert.equal(resolvedHost("https://registry.npmjs.org/a/-/a-1.tgz"), "https://registry.npmjs.org");
  assert.equal(resolvedHost("git+ssh://git@github.com/x/y.git#abc"), "git+ssh:github.com");
  assert.equal(resolvedHost(undefined), "(none)");
  assert.deepEqual(lockfileChanges({ baseText: null, headText: lock({}) }), { added: [], changed: [] });
  assert.throws(() => lockfileChanges({ baseText: null, headText: null }), /head commit/);
});

test("a new package.json has no base: every name is new except workspace packages on main", async () => {
  const r = await classify({
    files: [{ filename: "packages/new/package.json", status: "added" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: async () => {
      throw new Error("must not read base for an added file");
    },
    readHead: async () => pkg({ vitest: "5.1.2", "@spendwrit/contracts": "*" }),
    workspaceNames: workspaceNamesFrom([JSON.stringify({ name: "@spendwrit/contracts", devDependencies: { vitest: "5.1.2" } }), "{broken"])
  });
  assert.equal(r.tier, "B");
  assert.deepEqual(r.newDependencies, [{ file: "packages/new/package.json", added: ["vitest"], nonRegistry: [], fields: [] }]);
});

test("deleted package.json is ignored; node_modules package.json is not a manifest", async () => {
  const r = await classify({
    files: [{ filename: "packages/old/package.json", status: "removed" }, { filename: "x/node_modules/y/package.json", status: "added" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: none,
    readHead: async () => pkg({ evil: "1" }),
    workspaceNames: new Set()
  });
  assert.equal(r.tier, "A");
});

test("dependency helpers treat package.json as data", () => {
  assert.deepEqual([...dependencyNames(pkg({ a: "1" }, { b: "2" }))].sort(), ["a", "b"]);
  assert.deepEqual([...dependencyNames(null)], []);
  assert.throws(() => newDependencies({ baseText: null, headText: null }), /head commit/);
  assert.deepEqual(newDependencies({ baseText: pkg({ a: "1" }), headText: pkg({ a: "2" }, {}, { resolutions: { b: "1" } }) }), { added: ["b"], nonRegistry: [], fields: ["resolutions"] });
  assert.throws(() => dependencyNames("[]"), /not a JSON object/);
});

test("touchedPaths includes previous names", () => {
  assert.deepEqual(touchedPaths([{ filename: "b", previous_filename: "a" }, { filename: "c" }]), ["a", "b", "c"]);
});

test("summary escapes untrusted file names", () => {
  const md = summaryMarkdown({ tier: "B", reasons: ["x"], matched: [{ path: "a|b`<script>", patterns: [".github/"] }], newDependencies: [], label: false, errors: [] });
  assert.doesNotMatch(md, /<script>/i);
  assert.match(md, /a\\\|b'&lt;script&gt;/);
});

function fakeClient(pages, files = {}) {
  const calls = [];
  return {
    calls,
    async json(route) {
      calls.push(route);
      const page = Number(/[?&]page=(\d+)/.exec(route)[1]);
      return pages[page - 1] ?? [];
    },
    async raw(route) {
      calls.push(route);
      if (route in files) {
        const v = files[route];
        if (v instanceof Error) throw v;
        return v;
      }
      return null;
    }
  };
}

test("listPullFiles pages until an empty or short page", async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}`, status: "added" }));
  const c1 = fakeClient([full, [{ filename: "last", status: "modified" }]]);
  const r1 = await listPullFiles(c1, "o/r", 5);
  assert.equal(r1.files.length, 101);
  assert.equal(r1.incomplete, false);
  assert.equal(c1.calls[0], "repos/o/r/pulls/5/files?per_page=100&page=1");

  const c2 = fakeClient([full, full]);
  const r2 = await listPullFiles(c2, "o/r", 5);
  assert.equal(r2.files.length, 200);
  assert.equal(c2.calls.length, 3, "reads the empty third page");

  const c3 = fakeClient(Array.from({ length: MAX_PAGES }, () => full));
  const r3 = await listPullFiles(c3, "o/r", 5);
  assert.equal(r3.incomplete, true);
});

test("contentsReader encodes the path and falls back to the head repo", async () => {
  const sha = "a".repeat(40);
  const c = fakeClient([], {
    [`repos/base/r/contents/sites/a%20b/package.json?ref=${sha}`]: new Error("HTTP 404-ish"),
    [`repos/fork/r/contents/sites/a%20b/package.json?ref=${sha}`]: "{}"
  });
  const read = contentsReader(c, ["base/r", "fork/r"], sha);
  assert.equal(await read("sites/a b/package.json"), "{}");
});

test("contentsReader also falls back on a 404 (null), and returns null only if every repo has no file", async () => {
  const sha = "b".repeat(40);
  const c = fakeClient([], { [`repos/fork/r/contents/p/package.json?ref=${sha}`]: "{\"name\":\"p\"}" });
  assert.equal(await contentsReader(c, ["base/r", "fork/r"], sha)("p/package.json"), '{"name":"p"}');
  assert.equal(await contentsReader(c, ["base/r", "fork/r"], sha)("q/package.json"), null);
  const failing = fakeClient([], { [`repos/fork/r/contents/q/package.json?ref=${sha}`]: new Error("HTTP 500") });
  await assert.rejects(() => contentsReader(failing, ["base/r", "fork/r"], sha)("q/package.json"), /500/);
});
