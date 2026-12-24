import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { URLSearchParams } from "node:url";
import { FLOOR, TARGET, fundSandbox, redactor, topUpAmount, usd } from "../stripe-sandbox-fund.mjs";

// Synthetic, obviously fake keys (never real), built at test time so the
// secret scan doesn't see a key shape in the source.
const fake = (prefix, mode) => [prefix, mode, "SYNTHETICfakeKEY".padEnd(24, "0")].join("_");
const TEST_KEY = fake("sk", "test");
const LIVE_KEY = fake("sk", "live");
const SCRIPT = new URL("../stripe-sandbox-fund.mjs", import.meta.url).pathname;

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
function balance(amount, extra = {}) {
  return { object: "balance", livemode: false, available: [], pending: [], issuing: { available: amount === null ? [] : [{ amount, currency: "usd" }] }, ...extra };
}
/** Mock fetch answering in order; records every call. */
function mockFetch(...responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fn, calls };
}
function run(opts) {
  const lines = [];
  return fundSandbox({ log: (l) => lines.push(l), ...opts }).then((r) => ({ r, out: lines.join("\n") }));
}

test("defaults: floor $500, target $1,000 in USD cents", () => {
  assert.equal(FLOOR, 50_000);
  assert.equal(TARGET, 100_000);
  assert.equal(usd(123456), "$1,234.56");
});

test("topUpAmount is bounded by TARGET", () => {
  assert.equal(topUpAmount(50_000), 0);
  assert.equal(topUpAmount(49_999), 50_001);
  assert.equal(topUpAmount(0), 100_000);
  assert.equal(topUpAmount(-25_000), 100_000);
});

test("live key refused: exit 1 and no request made", async () => {
  for (const key of [LIVE_KEY, fake("rk", "live"), fake("rk", "test"), fake("pk", "test"), ` ${TEST_KEY}`]) {
    const { fn, calls } = mockFetch();
    const { r, out } = await run({ key, fetch: fn });
    assert.equal(r.status, "refused");
    assert.equal(r.exitCode, 1);
    assert.equal(calls.length, 0);
    assert.match(out, /REFUSED/);
    assert.ok(!out.includes(key.trim()));
  }
});

test("unset key: skipped, exit 0, no request", async () => {
  const { fn, calls } = mockFetch();
  const { r } = await run({ key: undefined, fetch: fn });
  assert.deepEqual([r.status, r.exitCode, calls.length], ["skipped", 0, 0]);
});

test("balance at or above the floor: only the balance read, no top-up", async () => {
  for (const amount of [FLOOR, 80_000, 250_000]) {
    const { fn, calls } = mockFetch(json(200, balance(amount)));
    const { r, out } = await run({ key: TEST_KEY, fetch: fn });
    assert.equal(r.status, "above-floor");
    assert.equal(r.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.stripe.com/v1/balance");
    assert.equal(calls[0].init.method, "GET");
    assert.match(out, /no top-up/);
  }
});

test("below the floor: one fund_balance call for TARGET - available, usd", async () => {
  const { fn, calls } = mockFetch(json(200, balance(12_345)), json(200, { object: "funding_instructions", livemode: false }));
  const { r, out } = await run({ key: TEST_KEY, fetch: fn });
  assert.equal(r.status, "funded");
  assert.equal(r.exitCode, 0);
  assert.equal(r.amount, 87_655);
  assert.equal(calls.length, 2);
  const post = calls[1];
  assert.equal(post.url, "https://api.stripe.com/v1/test_helpers/issuing/fund_balance");
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(post.init.headers.Authorization, `Bearer ${TEST_KEY}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(post.init.body)), { amount: "87655", currency: "usd" });
  assert.match(out, /was \$123\.45 .*added \$876\.55, now \$1,000\.00/);
});

test("no usd entry in issuing.available counts as zero: tops up TARGET", async () => {
  const { fn, calls } = mockFetch(json(200, balance(null)), json(200, {}));
  const { r } = await run({ key: TEST_KEY, fetch: fn });
  assert.equal(r.amount, TARGET);
  assert.equal(new URLSearchParams(calls[1].init.body).get("amount"), String(TARGET));
});

test("missing issuing object or livemode response: error, no top-up", async () => {
  for (const body of [{ object: "balance", available: [] }, balance(0, { livemode: true })]) {
    const { fn, calls } = mockFetch(json(200, body));
    const { r, out } = await run({ key: TEST_KEY, fetch: fn });
    assert.deepEqual([r.status, r.exitCode, calls.length], ["error", 1, 1]);
    assert.match(out, /FAILED.*app deploy is unaffected/);
  }
});

test("HTTP error on the balance read: exit 1, no top-up, status reported", async () => {
  const { fn, calls } = mockFetch(json(401, { error: { type: "invalid_request_error", message: `Invalid API Key provided: ${TEST_KEY}` } }));
  const { r, out } = await run({ key: TEST_KEY, fetch: fn });
  assert.deepEqual([r.status, r.exitCode, calls.length], ["error", 1, 1]);
  assert.match(out, /HTTP 401 \(invalid_request_error\)/);
  assert.ok(!out.includes(TEST_KEY));
  assert.ok(!out.includes("Invalid API Key"));
});

test("HTTP error on fund_balance: exit 1, clear message, one attempt only", async () => {
  const { fn, calls } = mockFetch(json(200, balance(0)), json(400, { error: { type: "invalid_request_error", code: "parameter_invalid_empty", message: "free text" } }));
  const { r, out } = await run({ key: TEST_KEY, fetch: fn });
  assert.deepEqual([r.status, r.exitCode, calls.length], ["error", 1, 2]);
  assert.match(out, /adding \$1,000\.00 failed: HTTP 400 \(invalid_request_error, parameter_invalid_empty\); balance stays \$0\.00/);
  assert.ok(!out.includes("free text"));
});

test("network error and non-JSON error bodies are handled", async () => {
  let m = mockFetch(new Error(`boom ${TEST_KEY}`));
  let res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.equal(res.r.exitCode, 1);
  assert.match(res.out, /network error/);
  assert.ok(!res.out.includes(TEST_KEY));

  m = mockFetch({ ok: false, status: 502, json: async () => { throw new SyntaxError("x"); } });
  res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.match(res.out, /HTTP 502;?/);
});

test("key never in output, whatever happens", async () => {
  const scenarios = [
    [json(200, balance(90_000))],
    [json(200, balance(1)), json(200, { echoed: TEST_KEY })],
    [json(500, { error: { type: TEST_KEY, code: TEST_KEY } })]
  ];
  for (const responses of scenarios) {
    const { fn } = mockFetch(...responses);
    const { out } = await run({ key: TEST_KEY, fetch: fn });
    assert.ok(!out.includes(TEST_KEY), out);
    assert.ok(!out.includes("Bearer"), out);
  }
  assert.equal(redactor(TEST_KEY)(`x ${TEST_KEY} y`), "x [redacted] y");
});

test("CLI: live key refused with exit 1 and the key not printed", () => {
  let err;
  try {
    execFileSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, STRIPE_SECRET_KEY: LIVE_KEY }, encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "expected a non-zero exit");
  assert.equal(err.status, 1);
  assert.match(err.stdout, /REFUSED/);
  assert.ok(!`${err.stdout}${err.stderr}`.includes(LIVE_KEY));
});
