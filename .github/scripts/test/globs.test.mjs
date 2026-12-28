import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePattern, matchPaths, parsePatterns, patternMatches } from "../lib/globs.mjs";

const m = (pattern, path) => patternMatches(compilePattern(pattern), path);

test("trailing slash: directory and everything below, never a file of that name", () => {
  assert.equal(m("packages/contracts/", "packages/contracts/src/index.ts"), true);
  assert.equal(m("packages/contracts/", "packages/contracts/package.json"), true);
  assert.equal(m("packages/contracts/", "packages/contracts"), false);
  assert.equal(m("packages/contracts/", "packages/contracts-extra/x.ts"), false);
  assert.equal(m("packages/contracts/", "x/packages/contracts/y.ts"), false, "anchored because of the middle slash");
  assert.equal(m(".github/", ".github/workflows/ci.yml"), true);
  assert.equal(m(".github/", "docs/.github/x"), true, "gitignore: no middle slash, so any directory of that name");
  assert.equal(m("/.github/", "docs/.github/x"), false);
});

test("single star stays inside one path segment", () => {
  assert.equal(m("sites/*/runtime/", "sites/buyer/runtime/vendor/a.js"), true);
  assert.equal(m("sites/*/runtime/", "sites/supplier/runtime/x.js"), true);
  assert.equal(m("sites/*/runtime/", "sites/buyer/src/runtime/x.js"), false);
  assert.equal(m("sites/*/runtime/", "sites/a/b/runtime/x.js"), false);
  assert.equal(m("sites/*/runtime/", "sites/runtime/x.js"), false);
});

test("prefix glob matches files and directories", () => {
  const p = "packages/decisions/combiner*";
  assert.equal(m(p, "packages/decisions/combiner.ts"), true);
  assert.equal(m(p, "packages/decisions/combiner.test.ts"), true);
  assert.equal(m(p, "packages/decisions/combiner/weights.ts"), true);
  assert.equal(m(p, "packages/decisions/src/combiner.ts"), false);
  assert.equal(m(p, "packages/decisions/client.ts"), false);
});

test("leading **/ matches at any depth including the root", () => {
  assert.equal(m("**/_headers", "_headers"), true);
  assert.equal(m("**/_headers", "sites/buyer/public/_headers"), true);
  assert.equal(m("**/_headers", "sites/buyer/public/_headers.bak"), false);
  assert.equal(m("**/_headers", "sites/buyer/public/my_headers"), false);
  assert.equal(m("**/wrangler*.toml", "services/supplier-kit/wrangler.a.toml"), true);
  assert.equal(m("**/wrangler*.toml", "wrangler.toml"), true);
  assert.equal(m("**/wrangler*.toml", "services/x/wrangler.json"), false);
});

test("**/x/** and /** forms", () => {
  assert.equal(m("**/fixtures/**", "packages/contracts/fixtures/a.json"), true);
  assert.equal(m("**/fixtures/**", "fixtures/a.json"), true);
  assert.equal(m("**/fixtures/**", "packages/fixtures"), false);
  assert.equal(m("**/fixtures/**", "packages/myfixtures/a.json"), false);
  assert.equal(m("docs/**", "docs/a/b.md"), true);
  assert.equal(m("docs/**", "docs"), false);
  assert.equal(m("a/**/b", "a/b"), true);
  assert.equal(m("a/**/b", "a/x/y/b"), true);
  assert.equal(m("a/**/b", "a/x/y/bc"), false);
});

test("patterns without a slash match a name at any depth", () => {
  assert.equal(m("wrangler.toml", "wrangler.toml"), true);
  assert.equal(m("wrangler.toml", "services/authority/wrangler.toml"), true);
  assert.equal(m("wrangler.toml", "services/authority/wrangler.toml.bak"), false);
  assert.equal(m("peer_policy*", "sites/buyer/network/peer_policy.json"), true);
  assert.equal(m("fixtures/", "a/fixtures/b.json"), true);
});

test("leading slash anchors", () => {
  assert.equal(m("/package.json", "package.json"), true);
  assert.equal(m("/package.json", "packages/a/package.json"), false);
});

test("dots and regex metacharacters are literal", () => {
  assert.equal(m("a.json", "axjson"), false);
  assert.equal(m("a+b(c).txt", "a+b(c).txt"), true);
  assert.equal(m("a$b", "a$b"), true);
});

test("? and character classes never match a slash", () => {
  assert.equal(m("file?.ts", "file1.ts"), true);
  assert.equal(m("file?.ts", "file12.ts"), false);
  assert.equal(m("a?b", "a/b"), false);
  assert.equal(m("wrangler.[ab].toml", "x/wrangler.a.toml"), true);
  assert.equal(m("wrangler.[ab].toml", "x/wrangler.c.toml"), false);
  assert.equal(m("wrangler.[!ab].toml", "x/wrangler.c.toml"), true);
  assert.equal(m("wrangler.[!ab].toml", "x/wrangler.a.toml"), false);
  assert.equal(m("x[a-c]", "xb"), true);
});

test("escapes", () => {
  assert.equal(m("\\#notes", "#notes"), true);
  assert.equal(m("a\\*b", "a*b"), true);
  assert.equal(m("a\\*b", "axb"), false);
});

test("matching is case-sensitive", () => {
  assert.equal(m(".github/", ".GitHub/workflows/x.yml"), false);
});

test("comments and blank lines are ignored; negation is refused", () => {
  const ps = parsePatterns("# comment\n\n  \nsites/*/runtime/\n");
  assert.equal(ps.length, 1);
  assert.throws(() => parsePatterns("a/\n!a/b"), /negated/);
});

test("matchPaths reports every pattern that hit", () => {
  const ps = parsePatterns("**/wrangler*.toml\nservices/sim-acquirer/\n");
  const hits = matchPaths(ps, ["services/sim-acquirer/wrangler.toml", "README.md"]);
  assert.deepEqual(hits, [{ path: "services/sim-acquirer/wrangler.toml", patterns: ["**/wrangler*.toml", "services/sim-acquirer/"] }]);
});

test("the real protected-paths.txt covers each protected area and nothing obvious else", () => {
  const ps = parsePatterns(readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8"));
  const prot = (p) => matchPaths(ps, [p]).length > 0;
  for (const p of [
    "packages/contracts/fixtures/must-reject/cases.json",
    "packages/contracts/site-actions/buyer-actions.json",
    "packages/contracts/fixtures/must-reject.ts",
    "packages/mandates/vitest.must-reject.config.ts",
    "packages/mandates/test/must-reject.test.ts",
    "packages/mandates/test/reissue.ts",
    "sites/buyer/scripts/build.mjs",
    "sites/shared/origin-build.mjs",
    "services/authority/payments/src/stripe.ts",
    "services/sim-acquirer/src/stripe.ts",
    "services/supplier-kit/src/keys.ts",
    "services/authority/src/decision-service.ts",
    "services/llm-budget/src/index.ts",
    "sites/shared/keys.ts",
    "sites/supplier-a/functions/.well-known/jwks.json.ts",
    "sites/buyer/runtime/vendor/runtime.js",
    "sites/supplier/runtime/patch.js",
    "sites/buyer/src/consent/ConsentCard.ts",
    "sites/buyer/functions/llm/default.ts",
    "sites/buyer/src/actions/dispatch.ts",
    "sites/buyer/src/actions.ts",
    "sites/supplier/src/consent.tsx",
    "sites/buyer/public/.well-known/agent-card.json",
    "agent-card.v1.json",
    "services/authority/agent-manifest.dev.json",
    "services/authority/src/signing-keys.ts",
    "services/authority/src/session.ts",
    "services/authority/src/quickbooks.ts",
    "sites/buyer/public/agent-manifest.json",
    "sites/supplier/configs/b/public/agent-manifest.json",
    "sites/buyer/network/peer_policy.json",
    "sites/buyer/public/_headers",
    "services/authority/wrangler.toml",
    "services/supplier-kit/wrangler.a.toml",
    "sites/buyer/wrangler.jsonc",
    "sites/buyer/.wrangler/deploy/config.json",
    ".wrangler/deploy/config.json",
    "sites/buyer/public/.well-known/jwks.json",
    "sites/buyer/public/.well-known/http-message-signatures-directory",
    ".github/workflows/ci.yml",
    ".github/CODEOWNERS",
    ".github/protected-paths.txt"
  ]) {
    assert.equal(prot(p), true, `${p} should be protected`);
  }
  for (const p of [
    // Agents may merge these since 28 Dec (DECISIONS.md D31).
    "packages/contracts/schemas/quote.json",
    "packages/mandates/src/verify.ts",
    "packages/receipts/src/chain.ts",
    "services/authority/payments/webhook.ts",
    "services/authority/src/approvals.ts",
    "services/authority/src/slack.ts",
    "services/authority/src/checkout.ts",
    "services/authority/src/allowance.ts",
    "services/authority/src/mandates.ts",
    "services/sim-acquirer/src/index.ts",
    "packages/policy-guard/policies/doa.cedar",
    "packages/decisions/combiner.ts",
    "packages/decisions/combiner/lattice.ts",
    "services/nonce-ledger/src/index.ts",
    "services/supplier-kit/src/quotes.ts",
    "README.md",
    "docs/STATUS.md",
    "tests/e2e/buyer.spec.ts",
    "eval/scenarios/s01.json",
    "sites/buyer/src/ui/Chat.ts",
    "sites/buyer/src/actionsList.ts",
    "sites/buyer/public/styles.css",
    "packages/decisions/client.ts",
    "services/authority/src/requisitions.ts",
    "package-lock.json",
    "package.json"
  ]) {
    assert.equal(prot(p), false, `${p} should not be protected`);
  }
});

test("CODEOWNERS lists the same areas as protected-paths.txt, plus migrations", () => {
  const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  const owners = read("CODEOWNERS").map((l) => {
    assert.match(l, /^\S+ +@jiaxingxue$/);
    return l.split(" ")[0].replace(/^\//, "");
  });
  assert.deepEqual(owners.sort(), [...read("protected-paths.txt"), "services/*/migrations/"].sort());
});
