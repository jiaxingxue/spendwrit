import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classify, summaryMarkdown, touchedPaths } from "../lib/classify.mjs";
import { dependencyNames, knownNamesFrom, newDependencies } from "../lib/deps.mjs";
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
    knownNames: new Set()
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
    knownNames: new Set()
  });
  assert.equal(r.tier, "B");
  assert.deepEqual(r.matched.map((x) => x.path), ["packages/mandates/x.ts"]);
});

test("Tier B: label tier-b", async () => {
  const r = await classify({ files: [{ filename: "README.md", status: "modified" }], labels: ["docs", "tier-b"], protectedPathsText: PROTECTED, readBase: none, readHead: none, knownNames: new Set() });
  assert.equal(r.tier, "B");
  assert.equal(r.label, true);
});

test("fail closed: missing or broken protected-paths.txt, incomplete file list", async () => {
  const base = { files: [{ filename: "README.md", status: "modified" }], labels: [], readBase: none, readHead: none, knownNames: new Set() };
  assert.equal((await classify({ ...base, protectedPathsText: null })).tier, "B");
  assert.equal((await classify({ ...base, protectedPathsText: "!x" })).tier, "B");
  assert.equal((await classify({ ...base, protectedPathsText: PROTECTED, incomplete: true })).tier, "B");
});

test("new dependency in a package.json is Tier B; version bump and lockfile-only are Tier A", async () => {
  const files = [{ filename: "packages/policy/package.json", status: "modified" }];
  const run = (baseText, headText, known = new Set()) =>
    classify({ files, labels: [], protectedPathsText: PROTECTED, readBase: async () => baseText, readHead: async () => headText, knownNames: known });

  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({ a: "1.0.0", evil: "1.0.0" }))).tier, "B");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({ a: "1.0.1" }))).tier, "A");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({}))).tier, "A", "removing is fine");
  assert.equal((await run(pkg({ a: "1.0.0" }), pkg({}, { a: "1.0.0" }))).tier, "A", "moving between fields is fine");
  assert.equal((await run(pkg({}), pkg({ ajv: "8.20.0" }), new Set(["ajv"]))).tier, "A", "already used on main");
  assert.equal((await run(pkg({}), pkg({ "@spendwrit/contracts": "*" }), new Set(["@spendwrit/contracts"]))).tier, "A", "workspace package");
  assert.equal((await run(pkg({ a: "1" }), pkg({ a: "npm:evil@1" }))).tier, "B", "npm alias to a new name");
  assert.equal((await run(pkg({ a: "1" }), pkg({ a: "github:evil/repo" }))).tier, "B", "non-registry spec");
  assert.equal((await run(pkg({}), pkg({}, {}, { overrides: { lodash: "4.17.21" } }))).tier, "B", "override pulls in a name");
  assert.equal((await run(pkg({}), "{ not json")).tier, "B", "unparseable head");

  const lockOnly = await classify({ files: [{ filename: "package-lock.json", status: "modified" }], labels: [], protectedPathsText: PROTECTED, readBase: none, readHead: none, knownNames: new Set() });
  assert.equal(lockOnly.tier, "A");
});

test("a new package.json is compared against everything main already has", async () => {
  const r = await classify({
    files: [{ filename: "packages/new/package.json", status: "added" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: async () => {
      throw new Error("must not read base for an added file");
    },
    readHead: async () => pkg({ vitest: "5.1.2", "left-pad": "1.0.0" }),
    knownNames: knownNamesFrom([pkg({}, { vitest: "5.1.2" })])
  });
  assert.equal(r.tier, "B");
  assert.deepEqual(r.newDependencies, [{ file: "packages/new/package.json", added: ["left-pad"], nonRegistry: [] }]);
});

test("deleted package.json is ignored; node_modules package.json is not a manifest", async () => {
  const r = await classify({
    files: [{ filename: "packages/old/package.json", status: "removed" }, { filename: "x/node_modules/y/package.json", status: "added" }],
    labels: [],
    protectedPathsText: PROTECTED,
    readBase: none,
    readHead: async () => pkg({ evil: "1" }),
    knownNames: new Set()
  });
  assert.equal(r.tier, "A");
});

test("dependency helpers treat package.json as data", () => {
  assert.deepEqual([...dependencyNames(pkg({ a: "1" }, { b: "2" }))].sort(), ["a", "b"]);
  assert.deepEqual([...dependencyNames(null)], []);
  assert.deepEqual(newDependencies({ baseText: null, headText: null }), { added: [], nonRegistry: [] });
  assert.throws(() => dependencyNames("[]"), /not a JSON object/);
});

test("touchedPaths includes previous names", () => {
  assert.deepEqual(touchedPaths([{ filename: "b", previous_filename: "a" }, { filename: "c" }]), ["a", "b", "c"]);
});

test("summary escapes untrusted file names", () => {
  const md = summaryMarkdown({ tier: "B", reasons: ["x"], matched: [{ path: "a|b`<script>", patterns: [".github/"] }], newDependencies: [], label: false, errors: [] });
  assert.doesNotMatch(md, /<script>/);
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
