/**
 * Stripe Issuing real-time authorization webhook: POST /api/stripe/issuing-authorization
 * (production URL https://spendwrit-buyer.pages.dev/api/stripe/issuing-authorization, reached through
 * the buyer site's /api forwarder, which must pass the raw body and Stripe-Signature unchanged).
 *
 * Decline by default (design §4 "Money controls"): approve only when every check passed before the
 * deadline. Any error, unknown card, missing/revoked/expired mandate, amount or currency other than
 * the mandate's, merchant other than the mandate's, a used nonce or the kill switch is a decline.
 * A bad or missing signature is 401 and decides nothing (Stripe then applies the endpoint's
 * timeout setting, which is decline). Nothing slow runs here: no Jev, no LLM, no outbound call; one
 * indexed D1 read, one directory read and one D1 transaction. The decision record is written after
 * the response (waitUntil) so it never delays the answer.
 *
 * Response per docs.stripe.com/issuing/controls/real-time-authorizations: status 200, JSON body
 * {"approved": bool}, Stripe-Version header (required).
 *
 * Card network (CARD_NETWORK_MODE, ./network.ts): the same handler serves both networks. In stripe
 * mode the Stripe-Signature must verify with STRIPE_WEBHOOK_SECRET; in simulated mode with
 * SIM_NETWORK_WEBHOOK_SECRET (the sim-acquirer signs exactly as Stripe does). The caller passes only
 * the current mode's secret, so the other network's signature is a 401. No mode: 503, decide nothing.
 * A card minted on the other network is declined (WEBHOOK_DECLINE_UNKNOWN_CARD). Every other check
 * is the same code in both modes. The record and the receipt carry card_network (P-WS5-5).
 */
import { CARD_NETWORK_LABELS, CURRENCY_EXPONENTS, type CurrencyCode, type ReceiptId, type VersionTuple, type WebhookDecision } from "@spendwrit/contracts";
import type { D1PreparedStatementLike } from "../../src/d1.js";
import type { IdSource } from "../../src/ids.js";
import type { ReceiptLog } from "../../src/receipts.js";
import { cardNetworkOf, type CardNetworkMode } from "./network.js";
import { verifyStripeSignature } from "./signature.js";
import type { CardWithFlags, PaymentsStore } from "./store.js";
import { STRIPE_API_VERSION } from "./stripe.js";

export const WEBHOOK_PATH = "/api/stripe/issuing-authorization";
/** Stripe waits 2 s; we answer well inside it. */
export const DEFAULT_DEADLINE_MS = 1500;
const MAX_BODY_BYTES = 256 * 1024;
/** How long the decision record waits for checks still running at the deadline, after the answer. */
const LATE_CHECKS_WAIT_MS = 5000;

export interface WebhookDeps {
  store: PaymentsStore;
  /** CARD_NETWORK_MODE. Null (missing or unknown): every request is refused. */
  network: CardNetworkMode | null;
  /**
   * The signing secret of `network` only: STRIPE_WEBHOOK_SECRET in stripe mode,
   * SIM_NETWORK_WEBHOOK_SECRET in simulated mode (Worker secrets). Absent: every request is refused.
   */
  secret: string | undefined;
  now: () => number;
  ids: IdSource;
  receipts: ReceiptLog;
  versions: VersionTuple;
  deadlineMs?: number;
  schedule: (work: Promise<unknown>) => void;
  /**
   * Simulated mode only: the simulated issuer's card spending controls (merchant category and
   * country locks), applied to a signed authorization before any webhook check, as Stripe applies a
   * card's controls before it calls the webhook. A "spending_controls" decline answers
   * {"approved": false, "network_decline": "spending_controls"} and writes no webhook decision
   * (Stripe would not have called the webhook). Unset in stripe mode, where Stripe does this.
   */
  networkControls?: (authorization: Record<string, unknown>) => Promise<"spending_controls" | null>;
}

type Check = "pass" | "fail" | "not_run";
type Checks = WebhookDecision["checks"];
type DeclineCode = Exclude<WebhookDecision["reason_code"], "WEBHOOK_APPROVED">;

interface Observed {
  authorization_ref: string | null;
  card_ref: string | null;
  amount: { amount_minor: number; currency: CurrencyCode } | null;
  network_id: string;
  name: string;
  category_code: string;
}

interface Outcome {
  reason_code: WebhookDecision["reason_code"];
  card: CardWithFlags | null;
  resolved_merchant_id: string | null;
}

const AUTH_REF = /^iauth_[A-Za-z0-9_]{6,64}$/;
const CARD_REF = /^ic_[A-Za-z0-9_]{6,64}$/;
const SYNTH_NETWORK_ID = /^SYNTH[0-9A-Z]{4,20}$/;

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function answer(approved: boolean, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ approved, ...extra }), {
    status,
    headers: { "content-type": "application/json", "stripe-version": STRIPE_API_VERSION, "cache-control": "no-store" }
  });
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** What the authorization says, read defensively (anything unreadable stays null and declines). */
function observe(auth: Record<string, unknown>): Observed {
  const cardField = auth.card;
  const card_ref = str(cardField) ?? (cardField && typeof cardField === "object" ? str((cardField as Record<string, unknown>).id) : null);
  const pending = (auth.pending_request ?? null) as Record<string, unknown> | null;
  const amountMinor = pending?.amount;
  const currency = str(pending?.currency)?.toUpperCase();
  const amount = Number.isSafeInteger(amountMinor) && (amountMinor as number) >= 0 && currency !== undefined && Object.hasOwn(CURRENCY_EXPONENTS, currency) ? { amount_minor: amountMinor as number, currency: currency as CurrencyCode } : null;
  const md = (auth.merchant_data ?? {}) as Record<string, unknown>;
  return {
    authorization_ref: str(auth.id),
    card_ref,
    amount,
    network_id: str(md.network_id) ?? "",
    name: str(md.name) ?? "",
    category_code: str(md.category_code) ?? ""
  };
}

class Deadline extends Error {}

function noop(): void {}

/** Never throws: anything unexpected is a decline. */
export async function handleIssuingAuthorization(request: Request, deps: WebhookDeps): Promise<Response> {
  try {
    return await handle(request, deps);
  } catch (error) {
    console.error("payments: webhook failed; declining", (error as Error)?.message);
    return answer(false);
  }
}

async function handle(request: Request, deps: WebhookDeps): Promise<Response> {
  const receivedMs = deps.now();
  if (request.method !== "POST") return answer(false, 405);
  const mode = deps.network;
  if (mode === null) {
    console.error("payments: CARD_NETWORK_MODE is not \"stripe\" or \"simulated\"; refusing every authorization");
    return answer(false, 503);
  }
  if (!deps.secret) {
    console.error(`payments: ${mode === "stripe" ? "STRIPE_WEBHOOK_SECRET" : "SIM_NETWORK_WEBHOOK_SECRET"} is not set or not usable; refusing every authorization`);
    return answer(false, 503);
  }
  const network = cardNetworkOf(mode);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return answer(false, 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return answer(false, 413);
  const sig = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), deps.secret, Math.floor(receivedMs / 1000));
  if (!sig.ok) {
    return answer(false, 401);
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return answer(false);
  }
  if (event.type !== "issuing_authorization.request") {
    // Signed, but not a real-time authorization request: nothing to decide.
    return new Response(JSON.stringify({ received: true }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  const auth = ((event.data as Record<string, unknown> | undefined)?.object ?? {}) as Record<string, unknown>;
  const obs = observe(auth);
  if (deps.networkControls && (await deps.networkControls(auth)) === "spending_controls") {
    console.info("payments: simulated card network declined the authorization on the card's spending controls (category or country lock)");
    return answer(false, 200, { network_decline: "spending_controls" });
  }

  const checks: Checks = { amount: "not_run", merchant: "not_run", mandate: "not_run", nonce: "not_run", kill_switch: "not_run" };
  const state: { card: CardWithFlags | null; resolved: string | null; expired: boolean; burnedLate: boolean } = { card: null, resolved: null, expired: false, burnedLate: false };

  const decide = async (): Promise<Outcome> => {
    const decline = (reason_code: DeclineCode): Outcome => ({ reason_code, card: state.card, resolved_merchant_id: state.resolved });
    if (auth.object !== "issuing.authorization" || auth.livemode !== false || !obs.authorization_ref || !AUTH_REF.test(obs.authorization_ref) || !obs.card_ref || !CARD_REF.test(obs.card_ref) || !obs.amount) {
      return decline("WEBHOOK_DECLINE_ERROR");
    }
    const card = await deps.store.cardForAuthorization(obs.card_ref);
    state.card = card;
    if (!card || card.card_network !== network) {
      // A card minted on the other network is unknown to this one (mode mismatch: refused).
      checks.mandate = "fail";
      return decline("WEBHOOK_DECLINE_UNKNOWN_CARD");
    }
    const nowMs = deps.now();
    const nowS = Math.floor(nowMs / 1000);
    checks.kill_switch = card.kill_switch_active ? "fail" : "pass";
    if (card.kill_switch_active) return decline("WEBHOOK_DECLINE_KILL_SWITCH");
    checks.mandate = card.state === "revoked" || card.expires_at_s <= nowS ? "fail" : "pass";
    if (checks.mandate === "fail") return decline("WEBHOOK_DECLINE_MANDATE_INVALID");

    checks.amount = obs.amount.currency === card.currency && obs.amount.amount_minor === card.amount_minor ? "pass" : "fail";
    state.resolved = SYNTH_NETWORK_ID.test(obs.network_id) ? await deps.store.merchantForNetwork(obs.network_id) : null;
    checks.merchant = state.resolved !== null && state.resolved === card.merchant_id && obs.network_id === card.merchant_network_id ? "pass" : "fail";
    if (checks.amount === "fail") return decline("WEBHOOK_DECLINE_AMOUNT_MISMATCH");
    if (checks.merchant === "fail") return decline("WEBHOOK_DECLINE_MERCHANT_MISMATCH");

    if (card.state === "used") {
      checks.nonce = "fail";
      return decline("WEBHOOK_DECLINE_NONCE_REPLAYED");
    }
    // Past the deadline we have already declined: never start burning the nonce for an answer Stripe won't get.
    if (state.expired) throw new Deadline();
    // The deadline can still fire while this transaction is in flight. Stripe then gets the timeout
    // decline (the race below has already answered) and the card may end up used. That burns the
    // nonce for a declined authorization, and we accept it: it fails closed (no charge goes
    // through; the buyer needs a new mandate), whereas un-consuming a nonce would reopen a replay
    // window. The decision record then shows nonce "pass" under WEBHOOK_DECLINE_TIMEOUT.
    if (await deps.store.consumeNonce(card, iso(nowMs), nowS)) {
      if (state.expired) state.burnedLate = true;
      checks.nonce = "pass";
      return { reason_code: "WEBHOOK_APPROVED", card, resolved_merchant_id: state.resolved };
    }
    // Lost the race: find out why, without approving.
    const now = await deps.store.cardForAuthorization(card.card_ref);
    if (now?.kill_switch_active) {
      checks.kill_switch = "fail";
      return decline("WEBHOOK_DECLINE_KILL_SWITCH");
    }
    if (!now || now.state === "revoked" || now.expires_at_s <= nowS) {
      checks.mandate = "fail";
      return decline("WEBHOOK_DECLINE_MANDATE_INVALID");
    }
    checks.nonce = "fail";
    return decline("WEBHOOK_DECLINE_NONCE_REPLAYED");
  };

  let outcome: Outcome;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The budget runs from receipt, so reading the body and checking the signature count against it.
  const budgetMs = Math.max(0, (deps.deadlineMs ?? DEFAULT_DEADLINE_MS) - (deps.now() - receivedMs));
  const decision = decide();
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        state.expired = true;
        reject(new Deadline());
      }, budgetMs);
    });
    outcome = await Promise.race([decision, deadline]);
  } catch (error) {
    const timedOut = error instanceof Deadline;
    if (!timedOut) console.error("payments: authorization check failed", (error as Error)?.message);
    outcome = { reason_code: timedOut ? "WEBHOOK_DECLINE_TIMEOUT" : "WEBHOOK_DECLINE_ERROR", card: state.card, resolved_merchant_id: state.resolved };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // A check still running at the deadline is reported as not_run; snapshot now.
  const snapshot: Checks = { ...checks };
  const approved = outcome.reason_code === "WEBHOOK_APPROVED";
  const decidedMs = deps.now();
  const record = buildRecord(deps, obs, outcome, snapshot, receivedMs, decidedMs, network);
  if (record) {
    if (outcome.reason_code === "WEBHOOK_DECLINE_TIMEOUT") {
      // Let checks still running finish (bounded) so a nonce burned after the deadline is recorded.
      let wait: ReturnType<typeof setTimeout> | undefined;
      const settled = Promise.race([decision.then(noop, noop), new Promise<void>((resolve) => (wait = setTimeout(resolve, LATE_CHECKS_WAIT_MS)))]);
      deps.schedule(
        settled.then(() => {
          clearTimeout(wait);
          if (state.burnedLate) record.checks.nonce = "pass";
          return persist(deps, record, outcome.card, network);
        })
      );
    } else {
      deps.schedule(persist(deps, record, outcome.card, network));
    }
  } else {
    console.error("payments: authorization declined without a decision record (unreadable authorization)");
  }
  return answer(approved);
}

function buildRecord(deps: WebhookDeps, obs: Observed, outcome: Outcome, checks: Checks, receivedMs: number, decidedMs: number, card_network: ReturnType<typeof cardNetworkOf>): WebhookDecision | null {
  if (!obs.authorization_ref || !AUTH_REF.test(obs.authorization_ref) || !obs.card_ref || !CARD_REF.test(obs.card_ref) || !obs.amount) return null;
  const card = outcome.card;
  const merchant: WebhookDecision["merchant"] = {
    // contracts 1.0.0 only admit synthetic network IDs here; anything else is recorded as a placeholder (docs/CONTRACT_CHANGES.md P-WS5-1).
    network_id: SYNTH_NETWORK_ID.test(obs.network_id) ? obs.network_id : "SYNTHUNKNOWN",
    name: obs.name.length > 0 ? obs.name.slice(0, 22) : "UNKNOWN",
    category_code: /^[0-9]{4}$/.test(obs.category_code) ? obs.category_code : "0000"
  };
  if (outcome.resolved_merchant_id) merchant.merchant_id = outcome.resolved_merchant_id;
  const reason = outcome.reason_code;
  const base = {
    record_id: deps.ids.next("whd"),
    authorization_ref: obs.authorization_ref as `iauth_${string}`,
    card_ref: obs.card_ref as `ic_${string}`,
    mandate_id: (card?.mandate_id ?? null) as WebhookDecision["mandate_id"],
    checks,
    amount: obs.amount,
    merchant,
    card_network,
    received_at: iso(receivedMs),
    decided_at: iso(decidedMs),
    latency_ms: Math.min(60000, Math.max(0, decidedMs - receivedMs)),
    synthetic: true as const
  };
  const bound = card
    ? { request_id: card.request_id, nonce: card.nonce, expected_merchant_id: card.merchant_id, mandate_amount: { amount_minor: card.amount_minor, currency: card.currency } }
    : {};
  if (reason === "WEBHOOK_APPROVED") {
    return { ...base, ...bound, decision: "approve", reason_code: reason, default_applied: false } as WebhookDecision;
  }
  const default_applied = reason === "WEBHOOK_DECLINE_TIMEOUT" || reason === "WEBHOOK_DECLINE_ERROR";
  return { ...base, ...bound, decision: "decline", reason_code: reason, default_applied } as WebhookDecision;
}

async function persist(deps: WebhookDeps, record: WebhookDecision, card: CardWithFlags | null, network: ReturnType<typeof cardNetworkOf>): Promise<void> {
  const decision = deps.store.insertDecision(record);
  const receipt = card && stageReceipt(deps, record, card, network);
  try {
    // One transaction: the decision record and its receipt are both written or neither is.
    await (receipt ? deps.store.db.batch([decision, receipt]) : decision.run());
  } catch (error) {
    console.error("payments: decision record write failed", (error as Error).message);
    return;
  }
  if (receipt) await deps.receipts.flush({ org_id: card.org_id, demo_run: card.demo_run });
}

/** Null where there is nothing to bind a receipt to. */
function stageReceipt(deps: WebhookDeps, record: WebhookDecision, card: CardWithFlags, network: ReturnType<typeof cardNetworkOf>): D1PreparedStatementLike | null {
  if (card.approved_action_digest === null) {
    console.error("payments: no receipt for this decision: its card was minted before migration 0006 and names no approved action");
    return null;
  }
  try {
    const toReceipt = (c: Check) => (c === "not_run" ? "skipped" : c);
    return deps.receipts.stage({ org_id: card.org_id, demo_run: card.demo_run }, {
      receipt_id: deps.ids.next("rcpt") as ReceiptId,
      request_id: card.request_id,
      event: "authorization_decided",
      actor: { actor_id: "svc_authority", role: "system" },
      subject: { mandate_id: record.mandate_id ?? undefined, card_ref: record.card_ref, authorization_ref: record.authorization_ref, webhook_record_id: record.record_id },
      amount: record.amount,
      reason_codes: [record.reason_code],
      checks: (Object.keys(record.checks) as (keyof Checks)[]).map((k) => ({ check: `webhook.${k}`, result: toReceipt(record.checks[k]) })),
      approved_action_digest: card.approved_action_digest,
      card_network: record.card_network ?? network,
      card_network_label: CARD_NETWORK_LABELS[record.card_network ?? network],
      versions: deps.versions,
      recorded_at: record.decided_at,
      synthetic: true
    });
  } catch (error) {
    console.error("payments: receipt could not be built", "authorization_decided", (error as Error).message);
    return null;
  }
}
