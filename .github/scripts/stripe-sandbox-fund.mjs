#!/usr/bin/env node
// stripe-sandbox-fund: top up the Stripe SANDBOX Issuing funds (USD) at
// production deploy time, so demo cards keep working. Runs as the last step of
// the deploy job in deploy-production.yml (continue-on-error: a Stripe problem
// is reported but never blocks or undoes the app deploy).
//
//   1. Refuse (exit 1, no request made) unless the key starts with "sk_test_".
//   2. GET /v1/balance. Two setups, detected from that response:
//
//   A. Issuing balance (v1): the response has issuing.available. Read its usd
//      amount and, only if below FLOOR, make ONE call to the test helper
//      POST /v1/test_helpers/issuing/fund_balance (form body: amount, currency).
//      Docs: https://docs.stripe.com/issuing/funding/balance.md and
//      https://docs.stripe.com/api/issuing/funding_instructions/fund.md
//
//   B. Financial account (v2, "Issuing for your business"): no
//      issuing.available, because the cards draw on a v2 FinancialAccount.
//      a. GET  /v2/money_management/financial_accounts: exactly one
//         (non-closed) account holding usd, else stop (never guess between
//         accounts).
//      b. Read its status first. Not "open" (Stripe documents open, pending,
//         closed), or any non-null entry under status_details (documented:
//         status_details.closed.reason), means restricted: no further
//         request, one "NOT FUNDED" line naming what Stripe reports.
//      c. Read balance.available.usd.value (+ inbound_pending.usd.value, so
//         a credit still in flight is not topped up twice).
//      d. Only if below FLOOR: GET /v2/money_management/financial_addresses
//         ?financial_account=fa_...; use an active usd bank_account address,
//         wait briefly for a pending one, or create one (POST, JSON) if there
//         is none (failed and archived ones don't count). If Stripe refuses
//         the create, or the address ends up failed or still pending: no
//         credit, one "NOT FUNDED" line.
//      e. ONE call to the sandbox-only test helper POST
//         /v2/money_management/test_helpers/financial_addresses/{id}/credit
//         with JSON {"amount":{"value":N,"currency":"usd"},"network":"ach"}.
//         A 4xx is reported as "Stripe refused the credit" with its error
//         code (restriction codes such as financial_account_capability_restricted
//         or storer_capability_not_active read "financial account restricted").
//      v2 requests send JSON and Stripe-Version FA_STRIPE_VERSION.
//      Docs: https://docs.stripe.com/issuing/for-your-business.md,
//      https://docs.stripe.com/global-payouts/testing.md,
//      https://docs.stripe.com/api/v2/money-management/financial-accounts/object.md,
//      https://docs.stripe.com/api/v2/money-management/financial-addresses/object.md,
//      https://docs.stripe.com/api/v2/money-management/financial-addresses/create.md and
//      https://docs.stripe.com/api/v2/money-management/financial-addresses/credit.md
//
//   Either way a run adds at most TARGET - (what is already there), once.
//
// Env: STRIPE_SECRET_KEY (production environment). Unset or empty: skipped
// (exit 0), like the other Batch C secrets. Output: amounts, object kinds,
// HTTP statuses and Stripe's enum-like codes only. The key, request headers,
// response bodies and Stripe's free-text messages are never printed. Every
// "FAILED" or "NOT FUNDED" outcome exits 1 so the workflow flags it; the step
// is continue-on-error, so the app deploy is never affected.

import { setTimeout as delay } from "node:timers/promises";
import { URLSearchParams } from "node:url";
import { isMain, summary } from "./lib/actions.mjs";

/** Top up when the sandbox Issuing balance is below this (USD cents: $500). */
export const FLOOR = 50_000;
/** Top up to this (USD cents: $1,000). One run never adds more than this. */
export const TARGET = 100_000;
export const CURRENCY = "usd";
export const API = "https://api.stripe.com";
/**
 * The demo purchase (docs/DECISIONS.md decision 15: $4,780.80 of chairs, USD
 * cents). Not used to compute the top-up; kept here so the gap between it and
 * TARGET is visible (see the PR for the recommended FLOOR/TARGET).
 */
export const DEMO_PURCHASE = 478_080;
/**
 * Stripe-Version for the v2 money_management calls: the value both guides use
 * (issuing/for-your-business.md, global-payouts/testing.md). The v1 calls send
 * no Stripe-Version (account default), as before.
 */
export const FA_STRIPE_VERSION = "2026-12-16.preview";
/** Test-helper rail for a USD credit (global-payouts/testing.md: "ach" for USD). */
export const FA_NETWORK = "ach";
/** How often, and how long apart, to re-read a new financial address that is still pending. */
export const ADDRESS_POLLS = 3;
export const ADDRESS_POLL_MS = 2_000;

const FA_ID = /^fa_[A-Za-z0-9_]{1,128}$/;
const FINADDR_ID = /^finaddr_[A-Za-z0-9_]{1,128}$/;

const STRIPE_CODE = /^[a-z0-9_]{1,64}$/;

/** "$1,234.56" for an integer number of USD cents. */
export function usd(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/** Amount (minor units) to add, 0 if none needed. Never more than TARGET. */
export function topUpAmount(available, floor = FLOOR, target = TARGET) {
  if (available >= floor) return 0;
  return Math.min(target, target - Math.max(0, available));
}

/**
 * Stripe error codes (create / credit a FinancialAddress, 2026-12-16.preview
 * reference) that mean the financial account itself can't take money yet.
 */
export const RESTRICTION_CODES = new Set([
  "financial_account_capability_not_enabled",
  "financial_account_capability_restricted",
  "financial_account_feature_restricted",
  "financial_account_not_in_open_status",
  "storer_capability_missing",
  "storer_capability_not_active"
]);

/** A Stripe value safe to print: enum-like or nothing. */
function code(v) {
  return typeof v === "string" && STRIPE_CODE.test(v) ? v : undefined;
}

/** Key-free facts about a failed Stripe response: HTTP status and enum-like error fields only. */
async function failureInfo(res) {
  let type;
  let errCode;
  try {
    const body = await res.json();
    // Only enum-like fields: Stripe's free-text `message` can echo part of the key.
    type = code(body?.error?.type);
    errCode = code(body?.error?.code);
  } catch {
    // no JSON body
  }
  const parts = [type, errCode].filter(Boolean);
  return { status: res.status, code: errCode, text: `HTTP ${res.status}${parts.length ? ` (${parts.join(", ")})` : ""}` };
}

/** Short, key-free description of a failed Stripe response. */
async function describeFailure(res) {
  return (await failureInfo(res)).text;
}

class FundError extends Error {}
/** Stripe reports the account or address can't take a credit: no credit was (or will be) made. */
class NotFunded extends FundError {}

/** A Stripe 4xx on an address create or credit, as a NotFunded (restricted code named as such). */
function refused(what, info) {
  if (info.code && RESTRICTION_CODES.has(info.code)) return new NotFunded(`financial account restricted: ${info.code} (${what}: ${info.text})`);
  return new NotFunded(`Stripe refused to ${what}: ${info.text}`);
}

/**
 * @param {object} o
 * @param {string | undefined} o.key   Stripe secret key
 * @param {typeof fetch} o.fetch       injected for tests
 * @param {(line: string) => void} o.log  receives every output line
 * @param {(ms: number) => Promise<void>} [o.sleep]  injected for tests
 * @returns {Promise<{ status: "skipped" | "refused" | "above-floor" | "funded" | "blocked" | "error", exitCode: number, setup?: "issuing_balance" | "financial_account", available?: number, amount?: number }>}
 */
export async function fundSandbox({ key, fetch: doFetch, log, floor = FLOOR, target = TARGET, sleep = (ms) => delay(ms) }) {
  if (!(Number.isSafeInteger(floor) && Number.isSafeInteger(target) && floor > 0 && target >= floor)) {
    throw new Error("bad FLOOR/TARGET");
  }
  if (key === undefined || key === "") {
    log("- STRIPE_SECRET_KEY not set in production: Issuing sandbox funding skipped.");
    return { status: "skipped", exitCode: 0 };
  }
  if (!key.startsWith("sk_test_")) {
    log("- REFUSED: STRIPE_SECRET_KEY is not a sandbox secret key (must start with sk_test_). No request was made.");
    return { status: "refused", exitCode: 1 };
  }
  const auth = { Authorization: `Bearer ${key}` };
  try {
    const body = await getJson(doFetch, `${API}/v1/balance`, auth, "read the balance");
    if (body?.livemode === true) throw new FundError("balance response says livemode: true; refusing to fund");
    const issuing = body?.issuing?.available;
    if (Array.isArray(issuing)) return await fundIssuingBalance({ doFetch, auth, log, floor, target, issuing });
    if (issuing !== undefined) throw new FundError("balance has an unreadable issuing.available");
    return await fundFinancialAccount({ doFetch, log, floor, target, sleep, auth: { ...auth, "Stripe-Version": FA_STRIPE_VERSION } });
  } catch (err) {
    if (err instanceof NotFunded) {
      log(`- NOT FUNDED: Stripe reports ${err.message}. No credit was made. The app deploy is unaffected.`);
      return { status: "blocked", exitCode: 1 };
    }
    if (!(err instanceof FundError)) throw err;
    log(`- FAILED: Stripe sandbox Issuing funding: ${err.message}. The app deploy is unaffected.`);
    return { status: "error", exitCode: 1 };
  }
}

/**
 * GET (or POST with a JSON body) and parse JSON; any failure becomes a key-free
 * FundError. With `onRefused`, a 4xx becomes whatever error it returns.
 */
async function getJson(doFetch, url, headers, what, post, onRefused) {
  let res;
  try {
    res = await doFetch(url, post === undefined ? { method: "GET", headers } : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(post) });
  } catch {
    throw new FundError(`could not reach Stripe to ${what} (network error)`);
  }
  if (!res.ok) {
    const info = await failureInfo(res);
    if (onRefused && info.status >= 400 && info.status < 500) throw onRefused(info);
    throw new FundError(`${what} failed: ${info.text}`);
  }
  try {
    return await res.json();
  } catch {
    throw new FundError(`${what} failed: response was not JSON`);
  }
}

/** Setup A: the v1 Issuing balance (unchanged from the first version of this script). */
async function fundIssuingBalance({ doFetch, auth, log, floor, target, issuing }) {
  const entry = issuing.find((b) => b?.currency === CURRENCY);
  const available = entry === undefined ? 0 : entry.amount;
  if (!Number.isSafeInteger(available)) throw new FundError("issuing.available usd amount is not an integer");

  const amount = topUpAmount(available, floor, target);
  if (amount === 0) {
    log(`- Issuing sandbox balance ${usd(available)} is at or above the floor ${usd(floor)}: no top-up.`);
    return { status: "above-floor", exitCode: 0, setup: "issuing_balance", available };
  }
  const form = new URLSearchParams({ amount: String(amount), currency: CURRENCY }).toString();
  let res;
  try {
    res = await doFetch(`${API}/v1/test_helpers/issuing/fund_balance`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
      body: form
    });
  } catch {
    throw new FundError(`could not reach Stripe to add ${usd(amount)} (network error); balance stays ${usd(available)}`);
  }
  if (!res.ok) throw new FundError(`adding ${usd(amount)} failed: ${await describeFailure(res)}; balance stays ${usd(available)}`);
  log(`- Issuing sandbox balance was ${usd(available)} (below ${usd(floor)}): added ${usd(amount)}, now ${usd(available + amount)}.`);
  return { status: "funded", exitCode: 0, setup: "issuing_balance", available, amount };
}

/** usd value of one v2 balance bucket ({ usd: { value, currency } }); absent counts as 0. */
function usdValue(bucket, what) {
  const entry = bucket?.[CURRENCY];
  if (entry === undefined || entry === null) return 0;
  if (!Number.isSafeInteger(entry.value) || entry.value < 0) throw new FundError(`financial account ${what} usd value is not a non-negative integer`);
  return entry.value;
}

function holdsUsd(fa) {
  const held = fa?.storage?.holds_currencies;
  return (Array.isArray(held) && held.includes(CURRENCY)) || fa?.balance?.available?.[CURRENCY] !== undefined;
}

/**
 * What Stripe reports that stops this account taking a credit, or undefined.
 * Documented: status open | pending | closed, and status_details.closed.reason.
 * Any other non-null status_details entry is treated as a restriction too and
 * reported by its key (and its `reason` or `code`, if enum-like).
 */
function accountRestriction(fa) {
  const details = fa?.status_details;
  const entries = details && typeof details === "object" ? Object.entries(details).filter(([, v]) => v !== null && v !== undefined) : [];
  const named = entries.map(([k, v]) => {
    const why = code(v?.reason) ?? code(v?.code);
    return `${code(k) ?? "unknown"}${why ? `: ${why}` : ""}`;
  });
  if (fa?.status !== "open") return `financial account not open: ${code(fa?.status) ?? "unknown status"}${named.length ? ` (${named.join(", ")})` : ""}`;
  if (named.length) return `financial account restricted: ${named.join(", ")}`;
  return undefined;
}

function isUsdAddressOf(a, faId) {
  return a?.financial_account === faId && (a?.bank_account?.currency === CURRENCY || a?.settlement_currency === CURRENCY);
}

function isActiveUsdAddress(a, faId) {
  return a?.status === "active" && a?.type === "bank_account" && a?.financial_account === faId && (a?.bank_account?.currency === CURRENCY || a?.settlement_currency === CURRENCY) && FINADDR_ID.test(String(a?.id)) && a?.livemode !== true;
}

/** Setup B: a v2 FinancialAccount ("Issuing for your business"). */
async function fundFinancialAccount({ doFetch, auth, log, floor, target, sleep }) {
  const list = await getJson(doFetch, `${API}/v2/money_management/financial_accounts?limit=20`, auth, "list the financial accounts (no issuing.available, so the v2 financial account setup was tried)");
  if (!Array.isArray(list?.data)) throw new FundError("financial account list has no data array");
  if (list.data.some((fa) => fa?.livemode === true)) throw new FundError("financial account list has a livemode: true account; refusing to fund");
  // Closed accounts are left out of the list by default (financial-accounts/list.md).
  const usdAccounts = list.data.filter((fa) => fa?.status !== "closed" && holdsUsd(fa));
  if (usdAccounts.length === 0) throw new FundError("no issuing.available and no USD financial account (is Issuing enabled on the sandbox account?)");
  if (usdAccounts.length > 1 || list.next_page_url) throw new FundError(`found ${usdAccounts.length} USD financial accounts${list.next_page_url ? " (and more pages)" : ""}; refusing to guess which one backs Issuing`);
  const fa = usdAccounts[0];
  if (!FA_ID.test(String(fa.id))) throw new FundError("financial account id is malformed");
  const restriction = accountRestriction(fa);
  if (restriction) throw new NotFunded(restriction);

  const available = usdValue(fa.balance?.available, "available");
  const inbound = usdValue(fa.balance?.inbound_pending, "inbound_pending");
  const held = available + inbound;
  const pendingNote = inbound > 0 ? ` (${usd(available)} available + ${usd(inbound)} inbound pending)` : "";
  const amount = topUpAmount(held, floor, target);
  if (amount === 0) {
    log(`- Financial account (sandbox) balance ${usd(held)}${pendingNote} is at or above the floor ${usd(floor)}: no top-up.`);
    return { status: "above-floor", exitCode: 0, setup: "financial_account", available: held };
  }

  const stays = `; balance stays ${usd(held)}`;
  let address;
  try {
    address = await usdAddress({ doFetch, auth, faId: fa.id, sleep });
  } catch (err) {
    if (err instanceof FundError) err.message += stays;
    throw err;
  }
  let res;
  try {
    res = await doFetch(`${API}/v2/money_management/test_helpers/financial_addresses/${address}/credit`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: { value: amount, currency: CURRENCY }, network: FA_NETWORK })
    });
  } catch {
    throw new FundError(`could not reach Stripe to credit ${usd(amount)} (network error)${stays}`);
  }
  if (!res.ok) {
    const info = await failureInfo(res);
    if (info.status >= 400 && info.status < 500) {
      const err = refused(`credit ${usd(amount)} by test helper`, info);
      err.message += stays;
      throw err;
    }
    throw new FundError(`crediting ${usd(amount)} failed: ${info.text}${stays}`);
  }
  let sim;
  try {
    sim = await res.json();
  } catch {
    sim = undefined;
  }
  if (sim?.status !== "accepted") throw new FundError(`crediting ${usd(amount)}: Stripe did not answer status accepted${stays}`);
  log(`- Financial account (sandbox) balance was ${usd(held)}${pendingNote} (below ${usd(floor)}): credited ${usd(amount)} by ${FA_NETWORK} test helper, about ${usd(held + amount)} once it settles (it can show as inbound pending first).`);
  return { status: "funded", exitCode: 0, setup: "financial_account", available: held, amount };
}

/** An active usd bank_account FinancialAddress of the account: found, or created (and briefly awaited). */
async function usdAddress({ doFetch, auth, faId, sleep }) {
  const url = `${API}/v2/money_management/financial_addresses?financial_account=${faId}&limit=20`;
  const read = async () => {
    const list = await getJson(doFetch, url, auth, "list the financial addresses");
    if (!Array.isArray(list?.data)) throw new FundError("financial address list has no data array");
    return list.data;
  };
  let addresses = await read();
  let active = addresses.find((a) => isActiveUsdAddress(a, faId));
  if (active) return active.id;
  // failed and archived addresses can't be used (financial-addresses/object.md); only a pending one is worth waiting for.
  const pending = addresses.some((a) => a?.status === "pending" && isUsdAddressOf(a, faId));
  if (!pending) {
    const what = "create a USD financial address";
    const created = await getJson(doFetch, `${API}/v2/money_management/financial_addresses`, auth, what, {
      financial_account: faId,
      type: "bank_account",
      bank_account: { currency: CURRENCY }
    }, (info) => refused(what, info));
    if (isActiveUsdAddress(created, faId)) return created.id;
    if (created?.status !== "pending") throw new NotFunded(`financial address ${code(created?.status) ?? "in an unknown status"} (the new USD address is not active or pending)`);
  }
  for (let i = 0; i < ADDRESS_POLLS; i += 1) {
    await sleep(ADDRESS_POLL_MS);
    addresses = await read();
    active = addresses.find((a) => isActiveUsdAddress(a, faId));
    if (active) return active.id;
    const failed = addresses.find((a) => isUsdAddressOf(a, faId) && (a?.status === "failed" || a?.status === "archived"));
    if (failed && !addresses.some((a) => a?.status === "pending" && isUsdAddressOf(a, faId))) throw new NotFunded(`financial address ${failed.status} (the USD address did not become active)`);
  }
  throw new NotFunded("financial address pending (the USD address is not active yet; the next deploy will credit it)");
}

/** Never let the key reach any output, whatever a message contains. */
export function redactor(key) {
  return (line) => (key ? line.split(key).join("[redacted]") : line);
}

if (isMain(import.meta.url)) {
  const key = process.env.STRIPE_SECRET_KEY;
  const redact = redactor(key);
  const log = (line) => {
    const safe = redact(line);
    process.stdout.write(`${safe}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) summary(safe);
  };
  if (process.env.GITHUB_STEP_SUMMARY) summary("## Stripe sandbox Issuing balance");
  try {
    const r = await fundSandbox({ key, fetch, log });
    process.exitCode = r.exitCode;
  } catch {
    log("- FAILED: Stripe sandbox Issuing funding hit an unexpected error. The app deploy is unaffected.");
    process.exitCode = 1;
  }
}
