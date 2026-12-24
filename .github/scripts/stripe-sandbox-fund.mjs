#!/usr/bin/env node
// stripe-sandbox-fund: top up the Stripe SANDBOX Issuing balance (USD) at
// production deploy time, so demo cards keep working. Runs as the last step of
// the deploy job in deploy-production.yml (continue-on-error: a Stripe problem
// is reported but never blocks or undoes the app deploy).
//
//   1. Refuse (exit 1, no request made) unless the key starts with "sk_test_".
//   2. GET /v1/balance and read issuing.available[currency=usd].amount.
//   3. Only if that is below FLOOR, make ONE call to the test-only helper
//      POST /v1/test_helpers/issuing/fund_balance (amount in minor units,
//      currency usd) for TARGET - available. So a run adds at most TARGET.
//
// Docs: https://docs.stripe.com/issuing/funding/balance.md and
// https://docs.stripe.com/api/issuing/funding_instructions/fund.md
// (parameters: amount, integer, required; currency, required).
//
// Env: STRIPE_SECRET_KEY (production environment). Unset or empty: skipped
// (exit 0), like the other Batch C secrets. Output: amounts and HTTP statuses
// only. The key, request headers and response bodies are never printed.

import { URLSearchParams } from "node:url";
import { isMain, summary } from "./lib/actions.mjs";

/** Top up when the sandbox Issuing balance is below this (USD cents: $500). */
export const FLOOR = 50_000;
/** Top up to this (USD cents: $1,000). One run never adds more than this. */
export const TARGET = 100_000;
export const CURRENCY = "usd";
export const API = "https://api.stripe.com";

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

/** Short, key-free description of a failed Stripe response. */
async function describeFailure(res) {
  let detail = "";
  try {
    const body = await res.json();
    const type = body?.error?.type;
    const code = body?.error?.code;
    // Only enum-like fields: Stripe's free-text `message` can echo part of the key.
    const parts = [type, code].filter((v) => typeof v === "string" && STRIPE_CODE.test(v));
    if (parts.length) detail = ` (${parts.join(", ")})`;
  } catch {
    // no JSON body
  }
  return `HTTP ${res.status}${detail}`;
}

class FundError extends Error {}

/**
 * @param {object} o
 * @param {string | undefined} o.key   Stripe secret key
 * @param {typeof fetch} o.fetch       injected for tests
 * @param {(line: string) => void} o.log  receives every output line
 * @returns {Promise<{ status: "skipped" | "refused" | "above-floor" | "funded" | "error", exitCode: number, available?: number, amount?: number }>}
 */
export async function fundSandbox({ key, fetch: doFetch, log, floor = FLOOR, target = TARGET }) {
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
    let res;
    try {
      res = await doFetch(`${API}/v1/balance`, { method: "GET", headers: auth });
    } catch {
      throw new FundError("could not reach Stripe to read the balance (network error)");
    }
    if (!res.ok) throw new FundError(`reading the balance failed: ${await describeFailure(res)}`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new FundError("reading the balance failed: response was not JSON");
    }
    if (body?.livemode === true) throw new FundError("balance response says livemode: true; refusing to fund");
    const issuing = body?.issuing?.available;
    if (!Array.isArray(issuing)) throw new FundError("balance has no issuing.available (is Issuing enabled on the sandbox account?)");
    const entry = issuing.find((b) => b?.currency === CURRENCY);
    const available = entry === undefined ? 0 : entry.amount;
    if (!Number.isSafeInteger(available)) throw new FundError("issuing.available usd amount is not an integer");

    const amount = topUpAmount(available, floor, target);
    if (amount === 0) {
      log(`- Issuing sandbox balance ${usd(available)} is at or above the floor ${usd(floor)}: no top-up.`);
      return { status: "above-floor", exitCode: 0, available };
    }
    const form = new URLSearchParams({ amount: String(amount), currency: CURRENCY }).toString();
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
    return { status: "funded", exitCode: 0, available, amount };
  } catch (err) {
    if (!(err instanceof FundError)) throw err;
    log(`- FAILED: Stripe sandbox Issuing funding: ${err.message}. The app deploy is unaffected.`);
    return { status: "error", exitCode: 1 };
  }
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
