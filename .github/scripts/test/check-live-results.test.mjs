import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { filesWithKey, needles } from "../check-live-results.mjs";

const SCRIPT = new URL("../check-live-results.mjs", import.meta.url).pathname;
// Made up at run time, so that no key-shaped text is in the repository.
const KEY = ["sk", "or", "v1", "0123456789abcdef".repeat(2).split("").map((c, i) => (i % 3 ? c : "xyz"[i % 2])).join("")].join("-");

function results(t, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "deep"));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}
const run = (dir, key = KEY) => spawnSync(process.execPath, [SCRIPT, dir], { env: { ...process.env, LIVE_KEY: key }, encoding: "utf8" });

test("passes results without the key", (t) => {
  const r = run(results(t, { "report.md": "All fine. sk-or-v1- is how a key starts.", "deep/run-1.json": "{}" }));
  assert.equal(r.status, 0, r.stderr);
});

test("fails on the key in any file, whole, cut off or encoded, and never prints it", (t) => {
  for (const text of [KEY, `Bearer ${KEY.slice(0, 26)}`, KEY.slice(-14), Buffer.from(KEY).toString("base64"), Buffer.from(`x${KEY}`).toString("base64"), Buffer.from(`xx${KEY}`).toString("base64"), Buffer.from(KEY).toString("hex")]) {
    const dir = results(t, { "report.md": "fine", "deep/run-1.json": `{"error":"${text}"}` });
    assert.deepEqual(filesWithKey(dir, KEY), ["deep/run-1.json"]);
    const r = run(dir);
    assert.equal(r.status, 1);
    assert.ok(!needles(KEY).some((n) => (r.stdout + r.stderr).includes(n)));
  }
});

test("fails when there is nothing to check, or no key to check for", (t) => {
  assert.equal(run("/nonexistent").status, 1);
  assert.equal(run(results(t, { "report.md": "" }), "").status, 1);
});

test("the workflow publishes results only after the check passed", () => {
  const yml = readFileSync(new URL("../../workflows/live-model-test.yml", import.meta.url), "utf8");
  const steps = yml.split(/\n {6}- /).slice(1);
  const publish = steps.filter((s) => /GITHUB_STEP_SUMMARY|upload-artifact/.test(s));
  assert.equal(publish.length, 2);
  for (const s of publish) assert.match(s, /if: always\(\) && steps\.demo\.outputs\.checked == 'yes'/);
  assert.equal(steps.filter((s) => s.includes("secrets.")).length, 1);
});
