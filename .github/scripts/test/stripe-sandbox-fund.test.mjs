import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { URLSearchParams } from "node:url";
import { ADDRESS_POLLS, DEMO_PURCHASE, FA_STRIPE_VERSION, FLOOR, TARGET, fundSandbox, redactor, topUpAmount, usd } from "../stripe-sandbox-fund.mjs";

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
  return fundSandbox({ log: (l) => lines.push(l), sleep: async () => {}, ...opts }).then((r) => ({ r, out: lines.join("\n") }));
}

// v2 "Issuing for your business" sandbox: no issuing.available in /v1/balance.
const V1_NO_ISSUING = { object: "balance", livemode: false, available: [{ amount: 0, currency: "usd" }], pending: [] };
const FA = "fa_test_SYNTHETIC0001";
const ADDR = "finaddr_test_SYNTHETIC0001";
function fa(available, { inbound = 0, id = FA, status = "open", livemode = false, currencies = ["usd"] } = {}) {
  return {
    id,
    object: "v2.money_management.financial_account",
    balance: { available: { usd: { value: available, currency: "usd" } }, inbound_pending: { usd: { value: inbound, currency: "usd" } }, outbound_pending: { usd: { value: 0, currency: "usd" } } },
    country: "US",
    livemode,
    status,
    storage: { holds_currencies: currencies },
    type: "storage"
  };
}
const faList = (...data) => ({ data, next_page_url: null, previous_page_url: null });
function addr(status = "active", extra = {}) {
  return { id: ADDR, object: "v2.money_management.financial_address", type: "bank_account", bank_account: { type: "aba", currency: "usd", country: "us" }, financial_account: FA, status, settlement_currency: "usd", livemode: false, ...extra };
}
const ACCEPTED = { object: "v2.money_management.financial_address_credit_simulation", status: "accepted", livemode: false };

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

test("livemode or unreadable issuing balance: error, no top-up", async () => {
  for (const body of [balance(0, { livemode: true }), { object: "balance", livemode: false, issuing: { available: "x" } }]) {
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

// ---- v2 financial account setup ("Issuing for your business") ----

test("no issuing.available: v2 path, credits the active USD address once, JSON + preview Stripe-Version", async () => {
  const { fn, calls } = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(12_345))), json(200, faList(addr())), json(200, ACCEPTED));
  const { r, out } = await run({ key: TEST_KEY, fetch: fn });
  assert.deepEqual([r.status, r.exitCode, r.setup, r.available, r.amount], ["funded", 0, "financial_account", 12_345, 87_655]);
  assert.deepEqual(
    calls.map((c) => [c.init.method, c.url]),
    [
      ["GET", "https://api.stripe.com/v1/balance"],
      ["GET", "https://api.stripe.com/v2/money_management/financial_accounts?limit=20"],
      ["GET", `https://api.stripe.com/v2/money_management/financial_addresses?financial_account=${FA}&limit=20`],
      ["POST", `https://api.stripe.com/v2/money_management/test_helpers/financial_addresses/${ADDR}/credit`]
    ]
  );
  assert.equal(calls[0].init.headers["Stripe-Version"], undefined);
  for (const c of calls.slice(1)) {
    assert.equal(c.init.headers["Stripe-Version"], FA_STRIPE_VERSION);
    assert.equal(c.init.headers.Authorization, `Bearer ${TEST_KEY}`);
  }
  assert.equal(FA_STRIPE_VERSION, "2026-12-16.preview");
  const post = calls[3];
  assert.equal(post.init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(post.init.body), { amount: { value: 87_655, currency: "usd" }, network: "ach" });
  assert.match(out, /Financial account \(sandbox\) balance was \$123\.45 .*credited \$876\.55 .*about \$1,000\.00/);
  assert.ok(!out.includes(TEST_KEY));
});

test("v2: available + inbound pending at or above the floor: no address lookup, no credit", async () => {
  for (const [available, inbound] of [[FLOOR, 0], [10_000, 45_000], [250_000, 0]]) {
    const { fn, calls } = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(available, { inbound }))));
    const { r, out } = await run({ key: TEST_KEY, fetch: fn });
    assert.deepEqual([r.status, r.exitCode, calls.length], ["above-floor", 0, 2]);
    assert.match(out, /no top-up/);
  }
});

test("v2: inbound pending counts toward the floor and the top-up stays bounded by TARGET", async () => {
  const { fn, calls } = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0, { inbound: 30_000 }))), json(200, faList(addr())), json(200, ACCEPTED));
  const { r, out } = await run({ key: TEST_KEY, fetch: fn });
  assert.equal(r.amount, 70_000);
  assert.equal(JSON.parse(calls[3].init.body).amount.value, 70_000);
  assert.match(out, /\$0\.00 available \+ \$300\.00 inbound pending/);
});

test("v2: no address yet: creates one USD bank_account address (JSON), then credits it", async () => {
  const other = addr("active", { id: "finaddr_test_SYNTHETICgbp", bank_account: { currency: "gbp" }, settlement_currency: "gbp" });
  const { fn, calls } = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList(other)), json(200, addr("active")), json(200, ACCEPTED));
  const { r } = await run({ key: TEST_KEY, fetch: fn });
  assert.deepEqual([r.status, r.amount], ["funded", TARGET]);
  const create = calls[3];
  assert.equal(create.url, "https://api.stripe.com/v2/money_management/financial_addresses");
  assert.equal(create.init.method, "POST");
  assert.equal(create.init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(create.init.body), { financial_account: FA, type: "bank_account", bank_account: { currency: "usd" } });
  assert.equal(calls[4].url, `https://api.stripe.com/v2/money_management/test_helpers/financial_addresses/${ADDR}/credit`);
});

test("v2: a new address that is pending is re-read a bounded number of times", async () => {
  // Becomes active on the second re-read.
  let m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList()), json(200, addr("pending")), json(200, faList(addr("pending"))), json(200, faList(addr())), json(200, ACCEPTED));
  let sleeps = 0;
  let res = await run({ key: TEST_KEY, fetch: m.fn, sleep: async () => void (sleeps += 1) });
  assert.equal(res.r.status, "funded");
  assert.equal(sleeps, 2);

  // Still pending after every re-read: error, no credit, no second create.
  const stillPending = Array.from({ length: ADDRESS_POLLS }, () => json(200, faList(addr("pending"))));
  m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList()), json(200, addr("pending")), ...stillPending);
  res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.deepEqual([res.r.status, res.r.exitCode], ["error", 1]);
  assert.equal(m.calls.filter((c) => c.url.includes("/credit")).length, 0);
  assert.equal(m.calls.filter((c) => c.init.method === "POST").length, 1);
  assert.match(res.out, /still pending; the next deploy will credit it; balance stays \$0\.00/);

  // An address already pending from an earlier run: no new one is created.
  m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList(addr("pending"))), json(200, faList(addr())), json(200, ACCEPTED));
  res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.equal(res.r.status, "funded");
  assert.equal(m.calls.filter((c) => c.url.endsWith("/financial_addresses")).length, 0);
});

test("v2: no open USD account, several accounts, more pages or a live account: error, no credit", async () => {
  const cases = [
    faList(),
    faList(fa(0, { status: "closed" })),
    faList({ ...fa(0, { currencies: ["gbp"] }), balance: { available: { gbp: { value: 0, currency: "gbp" } } } }),
    faList(fa(0), fa(0, { id: "fa_test_SYNTHETIC0002" })),
    { ...faList(fa(0)), next_page_url: "/v2/money_management/financial_accounts?page=x" },
    faList(fa(0, { livemode: true })),
    faList(fa(0, { id: "fa_test_bad/../x" })),
    { object: "list" }
  ];
  for (const body of cases) {
    const { fn, calls } = mockFetch(json(200, V1_NO_ISSUING), json(200, body));
    const { r, out } = await run({ key: TEST_KEY, fetch: fn });
    assert.deepEqual([r.status, r.exitCode, calls.length], ["error", 1, 2], JSON.stringify(body));
    assert.match(out, /FAILED.*app deploy is unaffected/);
  }
});

test("v2: unreadable balance value is an error", async () => {
  for (const value of [1.5, -1, "100"]) {
    const bad = fa(0);
    bad.balance.available.usd.value = value;
    const { fn } = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(bad)));
    const { r } = await run({ key: TEST_KEY, fetch: fn });
    assert.equal(r.status, "error");
  }
});

test("v2: credit refused or not accepted: exit 1, one attempt, enum fields only", async () => {
  let m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList(addr())), json(400, { error: { type: "invalid_request_error", code: "financial_addresses_api_only_in_sandbox", message: `free text ${TEST_KEY}` } }));
  let res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.deepEqual([res.r.status, res.r.exitCode, m.calls.length], ["error", 1, 4]);
  assert.match(res.out, /crediting \$1,000\.00 failed: HTTP 400 \(invalid_request_error, financial_addresses_api_only_in_sandbox\); balance stays \$0\.00/);
  assert.ok(!res.out.includes("free text"));
  assert.ok(!res.out.includes(TEST_KEY));

  m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList(addr())), json(200, { status: "rejected" }));
  res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.deepEqual([res.r.status, res.r.exitCode], ["error", 1]);
  assert.match(res.out, /did not answer status accepted/);
});

test("v2: HTTP errors on the account list or address create are reported without the key", async () => {
  let m = mockFetch(json(200, V1_NO_ISSUING), json(403, { error: { type: "invalid_request_error", code: "storer_capability_missing" } }));
  let res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.match(res.out, /list the financial accounts .* failed: HTTP 403 \(invalid_request_error, storer_capability_missing\)/);

  m = mockFetch(json(200, V1_NO_ISSUING), json(200, faList(fa(0))), json(200, faList()), json(400, { error: { type: TEST_KEY } }));
  res = await run({ key: TEST_KEY, fetch: m.fn });
  assert.equal(res.r.status, "error");
  assert.match(res.out, /create a USD financial address failed: HTTP 400; balance stays/);
  assert.ok(!res.out.includes(TEST_KEY));
});

test("DEMO_PURCHASE is the decision-15 award total ($4,780.80) and exceeds today's TARGET", () => {
  assert.equal(DEMO_PURCHASE, 478_080);
  assert.ok(DEMO_PURCHASE > TARGET);
});
