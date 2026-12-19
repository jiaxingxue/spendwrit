import { test } from "node:test";
import assert from "node:assert/strict";
import { addedLines, scanDiff, scanLine } from "../scan-secrets.mjs";

// Key-shaped samples are assembled at run time so this file itself never
// contains a string the scanners would flag.
const j = (...parts) => parts.join("");
const body = "AbCdEf0123456789GhIjKl0123456789";

const SAMPLES = {
  "anthropic-key": j("sk", "-ant-", "api03-", body),
  "openai-style-key": j("sk", "-proj-", body),
  "slack-token": j("xo", "xb-", "1234567890-", body),
  "stripe-restricted-key": j("rk", "_test_", body),
  "stripe-secret-key": j("sk", "_live_", body),
  "stripe-webhook-secret": j("wh", "sec_", body),
  "pem-private-key": j("-----BEGIN ", "EC ", "PRIVATE KEY-----"),
  "jwk-private-d": j('{"kty":"EC","crv":"P-256","', 'd', '":"', body, body, '"}')
};

test("each key shape is caught", () => {
  for (const [rule, sample] of Object.entries(SAMPLES)) {
    const ids = scanLine(`const x = "${sample}";`).map((h) => h.rule);
    assert.ok(ids.includes(rule), `${rule} not caught in ${rule}`);
  }
  assert.ok(scanLine(j("-----BEGIN ", "PRIVATE KEY-----")).length === 1);
  assert.ok(scanLine(j("-----BEGIN ", "OPENSSH PRIVATE KEY-----")).length === 1);
  assert.ok(scanLine(j("  d: '", body, body, "',")).some((h) => h.rule === "jwk-private-d"));
});

test("ordinary text is not flagged", () => {
  for (const line of [
    "const task-list = 1;",
    "risk-assessment-for-the-whole-supplier-network",
    "sk-loading-spinner-container-wide-version",
    '{"kty":"EC","crv":"P-256","x":"' + body + '","y":"' + body + '","kid":"k1"}',
    '"id": "' + body + body + '"',
    "-----BEGIN PUBLIC KEY-----",
    "Use STRIPE_SECRET_KEY from the production environment."
  ]) {
    assert.deepEqual(scanLine(line), [], line);
  }
});

test("findings are redacted", () => {
  const [hit] = scanLine(SAMPLES["stripe-secret-key"]);
  assert.ok(!hit.redacted.includes(body));
});

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,0 +10,2 @@",
  `+const k = "${SAMPLES["stripe-restricted-key"]}";`,
  "+const ok = 1;",
  "diff --git a/old.ts b/old.ts",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  `-const k = "${SAMPLES["stripe-restricted-key"]}";`,
  "diff --git a/packages/x/fixtures/fake.json b/packages/x/fixtures/fake.json",
  "--- /dev/null",
  "+++ b/packages/x/fixtures/fake.json",
  "@@ -0,0 +1 @@",
  `+${SAMPLES["jwk-private-d"]}`
].join("\n");

test("only added lines are scanned, with file and line numbers", () => {
  const added = addedLines(diff);
  assert.deepEqual(
    added.map((a) => [a.file, a.line]),
    [
      ["src/a.ts", 10],
      ["src/a.ts", 11],
      ["packages/x/fixtures/fake.json", 1]
    ]
  );
  const { findings, allowed } = scanDiff(diff);
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.rule]),
    [
      ["src/a.ts", 10, "stripe-restricted-key"],
      ["packages/x/fixtures/fake.json", 1, "jwk-private-d"]
    ]
  );
  assert.equal(allowed.length, 0);
});

test("the protected allowlist moves findings to 'allowed'", () => {
  const { findings, allowed } = scanDiff(diff, "# fake fixture keys\npackages/x/fixtures/fake.json\n");
  assert.equal(findings.length, 1);
  assert.equal(allowed.length, 1);
});
