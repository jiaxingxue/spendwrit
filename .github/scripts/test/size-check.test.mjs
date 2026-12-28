import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BINARY_LINES, countChangedLines, parseNameStatusZ, parseNumstatZ, verdict, LIMIT } from "../size-check.mjs";

const SCRIPT = new URL("../size-check.mjs", import.meta.url).pathname;
const PROTECTED = new URL("../../protected-paths.txt", import.meta.url).pathname;

test("parseNumstatZ handles plain, binary and renamed entries", () => {
  const out = "3\t1\tsrc/a.ts\0-\t-\timg.png\0" + "2\t0\t\0old/name.ts\0new/name.ts\0";
  assert.deepEqual(parseNumstatZ(out), [
    { path: "src/a.ts", added: 3, deleted: 1, binary: false },
    { path: "img.png", added: 0, deleted: 0, binary: true },
    { oldPath: "old/name.ts", path: "new/name.ts", added: 2, deleted: 0, binary: false }
  ]);
});

test("parseNameStatusZ maps statuses", () => {
  const out = "M\0a.ts\0A\0b.ts\0D\0c.ts\0R100\0old.ts\0new.ts\0";
  assert.deepEqual(parseNameStatusZ(out), [
    { filename: "a.ts", status: "modified" },
    { filename: "b.ts", status: "added" },
    { filename: "c.ts", status: "removed" },
    { filename: "new.ts", previous_filename: "old.ts", status: "renamed" }
  ]);
});

test("fixtures and lockfiles don't count; docs/handoff does; binaries count 1 line", () => {
  const entries = [
    { path: "src/a.ts", added: 100, deleted: 50 },
    { path: "packages/contracts/fixtures/golden/q.json", added: 900, deleted: 0 },
    { path: "package-lock.json", added: 3000, deleted: 2000 },
    { path: "services/x/package-lock.json", added: 10, deleted: 0 },
    { path: "docs/handoff/SpendWrit-design-v3.md", added: 500, deleted: 0 },
    { path: "docs/STATUS.md", added: 5, deleted: 5 },
    { path: "sites/buyer/public/logo.png", added: 0, deleted: 0, binary: true },
    { path: "packages/contracts/fixtures/x.bin", added: 0, deleted: 0, binary: true }
  ];
  const { total, skipped, counted } = countChangedLines(entries);
  assert.equal(total, 160 + 500 + BINARY_LINES);
  assert.equal(skipped.length, 4);
  assert.equal(counted.find((c) => c.binary).lines, BINARY_LINES);
});

test("verdict: limit, Tier B allowance and advice", () => {
  assert.equal(LIMIT, 1500);
  assert.equal(verdict({ total: LIMIT, tier: "A" }).pass, true);
  assert.equal(verdict({ total: LIMIT + 1, tier: "B" }).pass, true);
  const v = verdict({ total: LIMIT + 1, tier: "A" });
  assert.equal(v.pass, false);
  assert.match(v.message, /Split it/);
  assert.match(v.message, /tier-b/);
});

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();
}

function repoWith(files, { protectedOnMain = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "size-check-"));
  sh(dir, "init", "-q", "-b", "main");
  mkdirSync(path.join(dir, ".github"), { recursive: true });
  if (protectedOnMain) writeFileSync(path.join(dir, ".github/protected-paths.txt"), readFileSync(PROTECTED, "utf8"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "root", devDependencies: { vitest: "5" } }));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "base");
  const base = sh(dir, "rev-parse", "HEAD");
  sh(dir, "checkout", "-q", "-b", "pr");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text);
  }
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

function runScript({ dir, base, head }, labels = []) {
  try {
    execFileSync(process.execPath, [SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, GITHUB_STEP_SUMMARY: "", GITHUB_OUTPUT: "", EVENT_NAME: "pull_request", BASE_SHA: base, HEAD_SHA: head, PR_LABELS: JSON.stringify(labels) }
    });
    return 0;
  } catch (err) {
    return err.status;
  }
}

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";

test("end to end on a real git repo", () => {
  const small = repoWith({ "src/a.ts": lines(LIMIT), "packages/x/fixtures/big.json": lines(5000) });
  const big = repoWith({ "src/a.ts": lines(LIMIT + 1) });
  const bigProtected = repoWith({ "src/a.ts": lines(LIMIT + 1), "services/authority/src/session.ts": "x\n" });
  const bigNewDep = repoWith({ "src/a.ts": lines(LIMIT + 1), "packages/p/package.json": JSON.stringify({ name: "p", dependencies: { "left-pad": "1" } }) });
  const bigKnownDep = repoWith({ "src/a.ts": lines(LIMIT + 1), "package.json": JSON.stringify({ name: "root", devDependencies: { vitest: "5.1" } }) });
  const bigOtherFileDep = repoWith({ "src/a.ts": lines(LIMIT + 1), "packages/p/package.json": JSON.stringify({ name: "p", devDependencies: { vitest: "5" } }) });
  const noListOnMain = repoWith({ "src/a.ts": lines(LIMIT + 1), ".github/protected-paths.txt": "nothing-here/\n" }, { protectedOnMain: false });
  const handoff = repoWith({ "docs/handoff/x.md": lines(LIMIT + 1) });
  try {
    assert.equal(runScript(small), 0, "1,500 lines plus fixtures passes");
    assert.equal(runScript(big), 1, "1,501 lines in Tier A fails");
    assert.equal(runScript(big, ["tier-b"]), 0, "label makes it Tier B");
    assert.equal(runScript(bigProtected), 0, "protected path makes it Tier B");
    assert.equal(runScript(bigNewDep), 0, "new dependency makes it Tier B");
    assert.equal(runScript(bigKnownDep), 1, "a version bump in the same package.json is not a new dependency");
    assert.equal(runScript(bigOtherFileDep), 0, "a name used in another package.json is still new for this one");
    assert.equal(runScript(noListOnMain), 0, "no protected-paths.txt on main: Tier B, never the PR's own copy");
    assert.equal(runScript(handoff), 1, "docs/handoff counts");
  } finally {
    for (const r of [small, big, bigProtected, bigNewDep, bigKnownDep, bigOtherFileDep, noListOnMain, handoff]) rmSync(r.dir, { recursive: true, force: true });
  }
});
