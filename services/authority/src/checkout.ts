/**
 * From an approval to a paid order (design 2.3 steps 7 to 9):
 *
 *   approved, or awarded within the requester's limit → checkout_pending → paid | declined | outcome_unknown
 *
 *   0. Ask the supplier once more where it wants to be paid (payout.ts). If that changed, nothing is
 *      opened: the purchase goes back to waiting for an approval, now the owner's.
 *   1. Open a UCP checkout at the awarded supplier and read it back.
 *   2. Verify the supplier's signature and require exactly what was approved: every line, every
 *      amount and the currency. A line price that rounds differently is refused, never adjusted.
 *   3. Issue one closed mandate for it (at most 30 minutes) and record it before it leaves here.
 *   4. Mint the single-use card for that mandate, and complete the checkout with both.
 *   5. Believe the outcome only where our own record agrees: "paid" needs our webhook's approval as
 *      well as the supplier's signed order.
 *
 *   - One attempt per award. The first statement claims it, so nothing here runs twice, and no call
 *     to a supplier is ever repeated.
 *   - A call that may have happened but gave no clear answer ends as outcome_unknown.
 *   - The kill switch and the approval's expiry are checked again right before the mandate is
 *     issued, and the kill switch again by the database as mandate and card are written.
 *   - Suppliers, mandates and cards see the quote round's request ID only. The ID that created the
 *     purchase opens its receipt chain without a session, so it never leaves here.
 *
 * The supplier's name is compared with the sanctions list again at the same two moments. A match, or a
 * doubt that nobody was shown before approving, stops the purchase.
 *
 * An award within the requester's limit (allowance.ts) needs nobody's approval. Its mandate says so
 * and points to the signed policy receipt instead of an approver, and the rules run again right
 * before it is issued: if they would now ask for anyone's approval, nothing is bought.
 */
import { REASON_CODE_CATALOGUE, type Money, type PolicyOutcome, type ReasonCode, type ReceiptCheck, type ReceiptId, type RequestState, type Supplier } from "@spendwrit/contracts";
import { CLOSED_MANDATE_MAX_LIFETIME_SECONDS, exportPublicJwk, issueClosedMandate, presentClosedMandate, sha256B64u, summarizeSignedCheckout, verifyMerchantAuthorization, type Jwks, type NonceLedgerPort } from "@spendwrit/mandates";
import type { ReceiptDraft } from "@spendwrit/receipts";
import { MintRefused, type MintedCard, type Payments } from "../payments/src/index.js";
import { awardDigest, loadAllowance, WITHIN_LIMIT } from "./allowance.js";
import { ApprovalStore, cardDigest } from "./approvals.js";
import type { D1PreparedStatementLike } from "./d1.js";
import type { IdSource } from "./ids.js";
import { MandateStore } from "./mandates.js";
import { payoutDigest, type PayoutReading, type Payouts } from "./payout.js";
import type { ReceiptLog, ReceiptScope } from "./receipts.js";
import { OFAC_CODE, sanctionsCheck, unseenEntries, type Screening } from "./sanctions.js";
import type { SigningKeys } from "./signing-keys.js";
import { signerKid } from "./supplier-files.js";
import type { Next, RequestRow, Store } from "./store.js";
import type { CheckoutClient, CheckoutReply } from "./suppliers.js";

/** Workers end background work 30 s after the response, so a checkout this old is not running. */
export const CHECKOUT_STALE_MS = 120_000;
/** Too short a life to finish a checkout in is refused rather than tried. */
const MIN_LIFETIME_SECONDS = 60;
/** The webhook records its decision just after it answers; wait this long for the record. */
const DECISION_WAIT_MS = [50, 100, 200, 400, 800];
/** Opening and reading a checkout move no money: a short wait leaves room for the call that does. */
const SHORT_CALL_MS = 5000;
const ON_LIST = "vendor.sanctions_list";
const HANDLER = "com.spendwrit.issuing_card";
const HANDLER_ID = /^spendwrit_issuing_card_[a-z0-9_]{1,32}$/;
const ORDER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ACTOR = { actor_id: "svc_authority", role: "system" } as const;

export interface CheckoutDeps {
  store: Store;
  receipts: ReceiptLog;
  keys: Pick<SigningKeys, "signer">;
  ids: IdSource;
  /** Milliseconds since the epoch. */
  now: () => number;
  payments: Payments;
  /** Null where the suppliers have no checkout (SUPPLIER_MODE "fixtures" or unset). */
  suppliers: CheckoutClient | null;
  /** The mandate issuer: this deployment's buyer origin (on previews, the PR's own alias). */
  issuer: `https://${string}`;
  supplierTimeoutMs: number;
  /** The award's rules again, for a purchase nobody approved (AuthorityService.evaluateAllowance). */
  evaluateAllowance: (requisition_id: string) => Promise<PolicyOutcome>;
  payouts: Payouts;
  /** Changed payout details: the purchase waits for the owner again (AuthorityService.holdForPayout). */
  holdForPayout: (requisition_id: string, expires_at: string, reading: PayoutReading) => Promise<PolicyOutcome | null>;
  /** What the sanctions list says about the supplier now (AuthorityService.screenSupplier). */
  screenSupplier: (supplier: Supplier) => Promise<Screening>;
  /**
   * The nonce ledger suppliers read. The webhook's D1 transaction is what consumes a nonce; this
   * copies the result so a supplier refuses a used mandate before it asks for money.
   */
  ledger?: NonceLedgerPort | null;
  /** DEMO_TESTS = "on" (demo-tests.ts). */
  demoTests?: boolean;
  /** After a purchase is paid and its receipt is sealed. Nothing it does can change the purchase. */
  onPaid?: (requisition_id: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** Codes that ask for an approval or refuse, as opposed to those that say a check passed. */
const RAISES: ReadonlySet<ReasonCode> = new Set(REASON_CODE_CATALOGUE.filter((c) => c.outcome !== null && c.outcome !== "APPROVE_WITHIN_LIMIT").map((c) => c.code));

/** The purchase will not happen, and nothing was or can be charged. */
class Refused extends Error {
  constructor(readonly check: string, detail: string, readonly reasons: readonly ReasonCode[] = []) {
    super(detail);
  }
}
/** Something may have happened that we cannot see. */
class Unknown extends Error {
  constructor(readonly check: string, detail: string) {
    super(detail);
  }
}

/** What is bought: from the approved card, or from the award the policy allowed. */
interface Deal {
  requisition_id: string;
  request_id: string;
  award_id: string;
  lines: readonly Line[];
  quote_hash: string;
  decision_digest: string;
  reason_codes: readonly ReasonCode[];
  expires_at: string;
  /** The card asked for the owner's passkey, and the approval was given without one. */
  passkey_missing: boolean;
  /** As recorded when it was approved or allowed, and as computed again now. */
  approved_action_digest: string;
  digest: string;
}

/** Why it may be paid. Exactly one of these ends up in the mandate. */
type Basis = { approver_signature_ref: { receipt_id: ReceiptId; kid: string; method: "inbox" | "slack" | "inbox_passkey" } } | { policy_receipt_id: ReceiptId };

interface Purchase {
  deal: Deal;
  scope: ReceiptScope;
  payee: Supplier;
  total: Money;
  versions: ReceiptDraft["versions"];
  basis: Basis;
  sanctions?: Screening;
  session_id?: string;
  mandate?: { id: `mdc_${string}`; nonce: string; expires_at: number };
  card?: MintedCard;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const changed = (result: unknown): boolean => ((result as { meta?: { changes?: number } })?.meta?.changes ?? 0) > 0;
const fail = (check: string, reason_code?: ReasonCode): ReceiptCheck => ({ check, result: "fail", ...(reason_code ? { reason_code } : {}) });

function handlerId(checkout: Record<string, unknown>): string | null {
  const handlers = isRecord(checkout.ucp) && isRecord(checkout.ucp.payment_handlers) ? checkout.ucp.payment_handlers[HANDLER] : undefined;
  const id = Array.isArray(handlers) && handlers.length === 1 && isRecord(handlers[0]) ? handlers[0].id : undefined;
  return typeof id === "string" && HANDLER_ID.test(id) ? id : null;
}

/** The signed checkout costs more than was approved. */
function dearer(payload: Record<string, unknown>, approved: Money): boolean {
  try {
    const { total } = summarizeSignedCheckout(payload);
    return total.currency === approved.currency && total.amount_minor > approved.amount_minor;
  } catch {
    return false;
  }
}

interface Line {
  sku: string;
  quantity: number;
  unit_amount: Money;
}
/** The same items, quantities and prices, in any order. */
function sameLines(a: readonly Line[], b: readonly Line[]): boolean {
  const key = (lines: readonly Line[]) => JSON.stringify(lines.map((l) => [l.sku, l.quantity, l.unit_amount.amount_minor, l.unit_amount.currency]).sort());
  return key(a) === key(b);
}

export class Checkout {
  readonly #cards: ApprovalStore;
  readonly #mandates: MandateStore;

  constructor(private readonly deps: CheckoutDeps) {
    this.#cards = new ApprovalStore(deps.store);
    this.#mandates = new MandateStore(deps.store.db);
  }

  /** Buy what was approved. Never throws. Safe to call again: only the first call for an award does anything. With `only_run`, only for a purchase of that demo run. */
  async start(requisition_id: string, only_run?: string): Promise<void> {
    let p: Purchase | null = null;
    try {
      p = await this.#claim(requisition_id, only_run);
      if (p) await this.#buy(p);
    } catch (error) {
      console.error("authority: checkout ended", error instanceof Refused || error instanceof Unknown ? `${error.check}: ${error.message}` : (error as Error)?.message);
      // If this fails too, the next status read finds the purchase stale and records it as unknown.
      if (p) await this.#end(p, error).catch((e: unknown) => console.error("authority: checkout outcome not recorded yet", (e as Error)?.message));
    }
  }

  /** On a status read: a purchase whose background work died becomes outcome_unknown. True if it has an outcome now, whoever recorded it. */
  async recover(request: Pick<RequestRow, "state" | "requisition_id" | "updated_at">): Promise<boolean> {
    if (request.state !== "checkout_pending" || !request.requisition_id || this.deps.now() - Date.parse(request.updated_at) <= CHECKOUT_STALE_MS) return false;
    const p = await this.#load(request.requisition_id);
    if (!p) return false;
    await this.#end(p, new Unknown("checkout.stale", "the checkout stopped without an outcome"));
    return true;
  }

  /** The purchase as approved or as the policy allowed it, or null when there is neither to act on. */
  async #load(requisition_id: string): Promise<Purchase | null> {
    const row = await this.#cards.forRequisition(requisition_id, this.deps.now());
    if (!row) return this.#loadAllowed(requisition_id);
    const decided = row.decided;
    if (decided?.decision !== "approved" || !decided.approver_signature || !decided.receipt_id) return null;
    const decision = await this.deps.store.latestDecision(requisition_id);
    if (!decision) return null;
    const { kid, method } = decided.approver_signature;
    const { card } = row;
    return {
      deal: {
        requisition_id: row.requisition_id,
        request_id: card.request_id,
        award_id: card.award_id,
        lines: card.signed_fields.lines,
        quote_hash: card.signed_fields.quote_hash,
        decision_digest: card.gate.decision_digest,
        reason_codes: [...card.gate.reason_codes, "APPROVAL_GRANTED"],
        expires_at: card.expires_at,
        passkey_missing: card.gate.step_up_required && method !== "inbox_passkey",
        approved_action_digest: row.approved_action_digest,
        digest: await cardDigest(card)
      },
      scope: { org_id: row.org_id, demo_run: row.demo_run },
      payee: card.signed_fields.payee,
      total: card.signed_fields.amount,
      versions: decision.versions,
      basis: { approver_signature_ref: { receipt_id: decided.receipt_id as ReceiptId, kid, method } }
    };
  }

  async #loadAllowed(requisition_id: string): Promise<Purchase | null> {
    const a = await loadAllowance(this.deps.store, this.deps.receipts, requisition_id);
    return (
      a && {
        deal: {
          requisition_id,
          request_id: a.award.request_id,
          award_id: a.award.award_id,
          lines: a.award.lines,
          quote_hash: a.award.quote_hash,
          decision_digest: a.award.policy_decision_digest,
          reason_codes: a.decision.reason_codes,
          expires_at: a.expires_at,
          passkey_missing: a.decision.step_up_required,
          approved_action_digest: a.approved_action_digest,
          digest: await awardDigest(a.award)
        },
        scope: a.scope,
        payee: a.award.supplier,
        total: a.award.total,
        versions: a.decision.versions,
        basis: { policy_receipt_id: a.receipt_id as ReceiptId }
      }
    );
  }

  /** Moves approved (or, within the requester's limit, awarded) → checkout_pending. Null if there is nothing to do here, and then nothing changed. */
  async #claim(requisition_id: string, only_run?: string): Promise<Purchase | null> {
    const p = await this.#load(requisition_id);
    const from = p && "policy_receipt_id" in p.basis ? "awarded" : "approved";
    if (!p || (only_run !== undefined && p.scope.demo_run !== only_run) || (await this.deps.store.getRequest(p.deal.request_id))?.state !== from) return null;
    const missing = !this.deps.suppliers
      ? "these suppliers have no checkout (SUPPLIER_MODE is not \"http\")"
      : !(await this.deps.keys.signer("mandate"))
        ? "there is no mandate signing key"
        : this.deps.payments.network === null
          ? "CARD_NETWORK_MODE is not set"
          : null;
    if (missing) {
      console.warn(`authority: the purchase stays ${from} and nothing is bought: ${missing}`);
      return null;
    }
    // "Reset demo" ends a run's spend, and what no longer counts as spend is not bought.
    const counted = "EXISTS (SELECT 1 FROM spend_records WHERE requisition_id = ? AND active = 1)";
    const at = iso(this.deps.now());
    const [claimed] = await this.deps.store.db.batch([
      this.deps.store.db.prepare(`UPDATE requests SET state = 'checkout_pending', next = 'supplier', updated_at = ? WHERE request_id = ? AND state = ? AND ${counted}`).bind(at, p.deal.request_id, from, requisition_id),
      this.deps.store.db.prepare(`UPDATE requisitions SET state = 'checkout_pending' WHERE requisition_id = ? AND state = ? AND ${counted}`).bind(requisition_id, from, requisition_id)
    ]);
    return changed(claimed) ? p : null;
  }

  /** May this still be bought, now? */
  async #allowed(p: Purchase): Promise<void> {
    if (await this.deps.payments.store.killSwitchActive(p.scope.org_id, p.scope.demo_run)) throw new Refused("checkout.kill_switch", "the kill switch is on", ["KILL_SWITCH_ACTIVE"]);
    const approved = "approver_signature_ref" in p.basis;
    if (Date.parse(p.deal.expires_at) <= this.deps.now()) throw new Refused("checkout.approval_valid", "the approval or the supplier's quote has expired", [approved ? "APPROVAL_EXPIRED" : "QUOTE_EXPIRED"]);
    p.sanctions = await this.deps.screenSupplier(p.payee);
    const { result } = p.sanctions;
    if (result === "grey_band") await this.deps.receipts.flush(p.scope);
    if (result === "match" || (result !== "clear" && !p.deal.reason_codes.includes(OFAC_CODE[result])) || ("approver_signature_ref" in p.basis && (await unseenEntries(this.deps.store.db, p.sanctions, { receipt_id: p.basis.approver_signature_ref.receipt_id })))) throw new Refused(ON_LIST, `the sanctions list no longer clears this supplier: ${result}`, [OFAC_CODE[result]]);
    if (approved) return;
    const rules = await this.deps.evaluateAllowance(p.deal.requisition_id);
    if (rules.outcome !== "APPROVE_WITHIN_LIMIT") throw new Refused(WITHIN_LIMIT.check, "the rules now ask for an approval, or refuse", rules.reason_codes.filter((c) => RAISES.has(c)));
  }

  /**
   * The payout details again, just before paying. Returns the unchanged ones, or null when they
   * changed and the purchase now waits for the owner.
   */
  async #payout(p: Purchase): Promise<PayoutReading | null> {
    const { requisition_id, quote_hash } = p.deal;
    const suppliers = this.deps.suppliers!;
    const test = this.deps.demoTests === true && p.payee.merchant_id === "spendwrit-supplier-c" && (await this.deps.store.demoTest(requisition_id)) === "payout_change";
    const quote = await this.deps.store.db.prepare("SELECT COALESCE(revised_jws, jws) AS jws FROM quotes WHERE requisition_id = ? AND merchant_id = ? AND COALESCE(revised_quote_hash, quote_hash) = ?").bind(requisition_id, p.payee.merchant_id, quote_hash).first<{ jws: string }>();
    if (!quote) throw new Refused("checkout.approved_action", "the quote to be bought is not on record");
    const [answer, keys] = await Promise.all([suppliers.payoutDetails(p.payee, test ? "payout_change" : undefined).catch(() => null), suppliers.keys(p.payee.merchant_id).catch(() => [])]);
    const reading = await this.deps.payouts.check(p.scope, requisition_id, p.payee, answer, keys, signerKid(quote.jws), this.deps.now());
    if (!reading.details) throw new Refused(reading.checks.at(-1)!.check, "the supplier's payout details could not be read or verified", ["PAYOUT_DETAILS_UNVERIFIED"]);
    if (reading.result === "same") return reading;
    const blocked = await this.deps.holdForPayout(requisition_id, p.deal.expires_at, reading);
    if (blocked) throw new Refused("payout.unchanged", "the payout details changed and the rules no longer allow this purchase", ["PAYEE_CHANGE_HOLD", ...blocked.reason_codes.filter((c) => RAISES.has(c) && c !== "PAYEE_CHANGE_HOLD")]);
    return null;
  }

  async #buy(p: Purchase): Promise<void> {
    const { deal } = p;
    const suppliers = this.deps.suppliers!;
    const request_id = deal.request_id;
    const { digest } = deal;
    if (digest !== deal.approved_action_digest) throw new Refused("checkout.approved_action", "what is to be bought does not match the digest on record");
    if (deal.passkey_missing) throw new Refused("checkout.passkey", "the approval needed the owner's passkey and has none", ["STEP_UP_PASSKEY_REQUIRED"]);
    await this.#allowed(p);
    const payout = await this.#payout(p);
    if (!payout) return;

    const network = await this.deps.payments.store.networkMerchant(p.payee.merchant_id);
    if (!network) throw new Refused("checkout.merchant", "the card network does not know this merchant", ["MANDATE_MERCHANT_MISMATCH"]);
    const opened = await this.#ask("checkout.opened", (signal) => suppliers.openCheckout(p.payee, deal.lines, { request_id, idempotency_key: crypto.randomUUID() }, signal));
    const checkout = await this.#ask("checkout.read", (signal) => suppliers.readCheckout(p.payee, opened.id as string, { request_id }, signal));
    if (checkout.id !== opened.id) throw new Refused("checkout.read", "the supplier returned another checkout", ["MANDATE_CHECKOUT_UNBOUND"]);

    const keys: Jwks = {
      keys: await suppliers.keys(p.payee.merchant_id).catch(() => {
        throw new Refused("checkout.supplier_keys", "the supplier's public keys could not be read");
      })
    };
    const signed = await verifyMerchantAuthorization(checkout, keys).catch((error: unknown) => {
      const code = (error as { reason_code?: ReasonCode }).reason_code;
      throw new Refused("checkout.supplier_signature", "the supplier's checkout signature did not verify", [code === "MERCHANT_AUTHORIZATION_MISSING" ? code : "MERCHANT_AUTHORIZATION_INVALID"]);
    });
    p.session_id = checkout.id as string;
    const handler_id = handlerId(checkout);
    if (checkout.status !== "ready_for_complete" || !handler_id) throw new Refused("checkout.payable", "the checkout cannot be completed with our payment handler");

    // The mandate ends with whichever ends first: 30 minutes, the approval or the checkout.
    const expires = typeof checkout.expires_at === "string" ? Date.parse(checkout.expires_at) : NaN;
    const now = Math.floor(this.deps.now() / 1000);
    const lifetimeSeconds = Math.min(CLOSED_MANDATE_MAX_LIFETIME_SECONDS, Math.floor(Date.parse(deal.expires_at) / 1000) - now, Math.floor(expires / 1000) - now);
    if (!(lifetimeSeconds >= MIN_LIFETIME_SECONDS)) throw new Refused("checkout.time_left", "too little time is left to complete this checkout", ["MANDATE_EXPIRED"]);

    const issuer = await this.deps.keys.signer("mandate");
    if (!issuer) throw new Refused("mandate.issued", "there is no mandate signing key");
    // The holder key lives for this purchase only and cannot be exported: only this call can present the mandate.
    const holder = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const mandate_id = this.deps.ids.next("mdc") as `mdc_${string}`;
    // Last look before anything that can pay exists.
    await this.#allowed(p);
    const issued = await issueClosedMandate({
      issuer: { iss: this.deps.issuer, kid: issuer.kid, privateKey: issuer.privateKey },
      holderJwk: await exportPublicJwk(holder.publicKey, { kid: `holder-${mandate_id}` }),
      checkout,
      supplierJwks: keys,
      merchantId: p.payee.merchant_id,
      approved: { amount: p.total, line_items: deal.lines.map(({ sku, quantity, unit_amount }) => ({ sku, quantity, unit_amount })) },
      claims: { mandate_id, request_id, quote_hash: deal.quote_hash, policy_decision_digest: deal.decision_digest, ...p.basis },
      now,
      lifetimeSeconds
    });
    if (!issued.ok) throw new Refused("checkout.equals_award", issued.detail, [...(dearer(signed.payload, p.total) ? (["PRICE_RISE_RECONFIRM"] as const) : []), issued.reason_code]);
    const { claims, nonce, expires_at } = issued.value;
    const presentation = await presentClosedMandate({ sdJwt: issued.value.sdJwt, holderPrivateKey: holder.privateKey, aud: p.payee.origin, now });

    // Everything about the mandate is on record before it leaves: a crash after this leaves a trace.
    const complete_key = crypto.randomUUID();
    const at = iso(this.deps.now());
    const { spendwrit } = claims;
    const [inserted] = await this.deps.store.db.batch([
      this.#mandates.insert({
        mandate_id,
        requisition_id: p.deal.requisition_id,
        award_id: deal.award_id,
        request_id,
        scope: p.scope,
        checkout_session_id: p.session_id,
        complete_key,
        nonce,
        approved_action_digest: digest,
        summary: { iss: claims.iss, iat: claims.iat, exp: claims.exp, merchant_id: spendwrit.merchant_id, request_id, checkout_hash: claims.checkout_hash, policy_decision_digest: spendwrit.policy_decision_digest, amount: spendwrit.amount, line_items: spendwrit.line_items },
        presentation_digest: await sha256B64u(presentation),
        at
      }),
      this.deps.payouts.insertRead(p.deal.requisition_id, p.payee.merchant_id, "payment", payout.details!, at),
      this.#receipt(p, "checkout_signed", at, { checks: [{ check: "payout.unchanged", result: "pass" }, { check: "checkout.supplier_signature", result: "pass" }, { check: "checkout.equals_award", result: "pass" }], payout_details_digest: await payoutDigest(p.payee.merchant_id, payout.details!.account_ref) }, { select: "SELECT 1 FROM mandates WHERE mandate_id = ?", values: [mandate_id] }),
      this.#receipt(p, "mandate_issued", at, { subject: { mandate_id }, checks: [{ check: "mandate.kill_switch", result: "pass" }, "policy_receipt_id" in p.basis ? { ...WITHIN_LIMIT } : { check: "mandate.approval_valid", result: "pass" }, ...(p.sanctions ? [sanctionsCheck(p.sanctions.result)] : [])], ...(p.sanctions ? { sanctions_list: p.sanctions.list } : {}), approved_action_digest: digest }, { select: "SELECT 1 FROM mandates WHERE mandate_id = ?", values: [mandate_id] })
    ]);
    if (!changed(inserted)) {
      await this.#allowed(p);
      throw new Refused("mandate.issued", "the purchase was closed or its demo run was reset while it ran");
    }
    p.mandate = { id: mandate_id, nonce, expires_at };
    await this.deps.receipts.flush(p.scope);

    try {
      p.card = await this.deps.payments.mintCard({
        mandate_id,
        request_id,
        org_id: p.scope.org_id,
        demo_run: p.scope.demo_run,
        nonce,
        amount: spendwrit.amount,
        merchant: { merchant_id: p.payee.merchant_id, network_id: network.network_id, ...(network.category_code ? { category_code: network.category_code } : {}), ...(network.country ? { country: network.country } : {}) },
        expires_at: iso(expires_at * 1000),
        approved_action_digest: digest
      });
    } catch (error) {
      if (!(error instanceof MintRefused)) throw new Unknown("card.minted", (error as Error).message);
      const killed = await this.deps.payments.store.killSwitchActive(p.scope.org_id, p.scope.demo_run);
      throw new Refused("card.minted", error.message, [killed ? "KILL_SWITCH_ACTIVE" : "MANDATE_REVOKED"]);
    }

    const body = {
      ap2: { checkout_mandate: presentation },
      payment: { instruments: [{ id: `instr_${crypto.randomUUID().replaceAll("-", "")}`, handler_id, type: "card", selected: true, credential: { type: "spendwrit_issuing_card_ref", token: p.card.card_ref, expiry: p.card.expires_at, mandate_id } }] }
    };
    // A visitor's own test: Supplier C is told to ask for more than this mandate allows. Nothing here,
    // in the card or in the webhook treats the purchase differently.
    const overcharge = this.deps.demoTests === true && p.payee.merchant_id === "spendwrit-supplier-c" && (await this.deps.store.demoTest(deal.requisition_id)) === "overcharge";
    const answer = await this.#ask("checkout.completed", (signal) => suppliers.completeCheckout(p.payee, p.session_id!, body, { request_id, idempotency_key: complete_key, ...(overcharge ? { demo_test: "overcharge" as const } : {}) }, signal));
    await this.#settle(p, p.card, answer, keys);
  }

  /** The supplier has answered the complete request. What it says counts only as far as our own record agrees. */
  async #settle(p: Purchase, card: MintedCard, answer: Record<string, unknown>, keys: Jwks): Promise<void> {
    if (answer.status === "complete_in_progress") throw new Unknown("checkout.completed", "the supplier does not know the payment's outcome");
    if (answer.status !== "completed") throw new Refused("checkout.completed", "the supplier did not complete the checkout");
    const order = isRecord(answer.order) && typeof answer.order.id === "string" && ORDER_ID.test(answer.order.id) ? answer.order.id : null;
    const sold = await verifyMerchantAuthorization(answer, keys)
      .then(({ payload }) => summarizeSignedCheckout(payload))
      .catch(() => null);
    if (!order || !sold || sold.id !== p.session_id || sold.currency !== p.total.currency || sold.total.amount_minor !== p.total.amount_minor || !sameLines(sold.lines, p.deal.lines)) throw new Unknown("order.supplier_signature", "the supplier's order is not signed for this purchase");
    const decision = await this.#webhookDecision(card.card_ref);
    if (decision?.decision !== "approve") throw new Unknown("order.payment_authorized", "the supplier reports an order our webhook has no approval for");

    const at = iso(this.deps.now());
    const receipt = this.#receipt(
      p,
      "order_confirmed",
      at,
      {
        subject: { mandate_id: p.mandate!.id, card_ref: card.card_ref, authorization_ref: decision.authorization_ref, webhook_record_id: decision.record_id },
        checks: [{ check: "order.supplier_signature", result: "pass" }, { check: "order.payment_authorized", result: "pass", reason_code: "WEBHOOK_APPROVED" }],
        reason_codes: ["WEBHOOK_APPROVED"]
      },
      this.#pending(p)
    );
    await this.deps.store.db.batch([receipt, this.#mandates.setOrder(p.mandate!.id, order, at), ...this.#move(p, "paid", ["WEBHOOK_APPROVED"], "receiver", at)]);
    await this.deps.receipts.flush(p.scope);
    await this.#mirrorNonce(p);
    await this.deps.onPaid?.(p.deal.requisition_id).catch((error: unknown) => console.error("authority: after paid", (error as Error)?.message));
  }

  /** Records how a purchase that was not paid ended. False if it already had an outcome. */
  async #end(p: Purchase, error: unknown): Promise<boolean> {
    const at = iso(this.deps.now());
    let end = error;
    // However it ended, first make sure nothing can be charged from now on. The first run may have
    // recorded a mandate this call does not know of.
    const mandate = p.mandate ? null : await this.#mandates.forAward(p.deal.award_id);
    if (mandate) {
      p.mandate = { id: mandate.id as `mdc_${string}`, nonce: mandate.nonce, expires_at: mandate.expires_at };
      p.session_id = mandate.checkout_session_id;
    }
    if (p.mandate) await this.deps.store.db.batch(this.#mandates.revoke(p.mandate.id, at));
    if (error instanceof Refused && p.mandate) {
      // Then see whether something already was. A used card means yes, unless we know our webhook
      // answered too late and the network declined.
      const decision = p.card ? await this.#webhookDecision(p.card.card_ref, DECISION_WAIT_MS.slice(0, 2)) : null;
      const card = await this.deps.payments.store.cardByMandate(p.mandate.id);
      if (decision?.decision === "approve" || (card?.state === "used" && decision?.reason_code !== "WEBHOOK_DECLINE_TIMEOUT")) end = new Unknown("order.payment_authorized", "the supplier refused a checkout our webhook approved a payment for");
      else if (decision) end = new Refused(error.check, error.message, [decision.reason_code]);
    }
    // With no card there was nothing to pay with, and now there never will be: whatever the supplier
    // made of the checkout, this is not spend.
    const unpaid = !p.mandate || !(await this.deps.payments.store.cardByMandate(p.mandate.id));
    const refused = end instanceof Refused ? end : null;
    const check = refused ? refused.check : end instanceof Unknown ? end.check : "checkout.run";
    const reasons: readonly ReasonCode[] = refused ? refused.reasons : ["OUTCOME_UNKNOWN"];
    // The contract has no event for a purchase that stopped: checkout_signed with the failed check says where.
    const receipt = this.#receipt(p, refused ? "checkout_signed" : "outcome_unknown", at, { ...(p.mandate ? { subject: { mandate_id: p.mandate.id } } : {}), checks: [fail(check, reasons[0])], ...(check === ON_LIST && p.sanctions ? { sanctions_list: p.sanctions.list } : {}), reason_codes: [...reasons], ...(refused ? { outcome: "BLOCK" as const } : {}) }, this.#pending(p));
    const results = await this.deps.store.db.batch([
      receipt,
      // Not bought: it stops counting as spend. Unknown keeps counting if it may have been paid.
      // A card made just now by a first run that is somehow still going keeps it counting.
      ...(refused || unpaid ? [this.deps.store.db.prepare(`UPDATE spend_records SET active = 0 WHERE requisition_id = ? AND EXISTS (SELECT 1 FROM requests WHERE request_id = ? AND state = 'checkout_pending')${refused && p.mandate ? "" : " AND NOT EXISTS (SELECT 1 FROM payment_cards c JOIN mandates m ON m.mandate_id = c.mandate_id WHERE m.requisition_id = spend_records.requisition_id)"}`).bind(p.deal.requisition_id, p.deal.request_id)] : []),
      ...(p.mandate ? [] : this.#mandates.revokeForAward(p.deal.award_id, at)),
      ...this.#move(p, refused ? "declined" : "outcome_unknown", reasons, "requester", at)
    ]);
    await this.deps.receipts.flush(p.scope);
    await this.#mirrorNonce(p);
    return changed(results.at(-1));
  }

  #pending(p: Purchase) {
    return { select: "SELECT 1 FROM requests WHERE request_id = ? AND state = 'checkout_pending'", values: [p.deal.request_id] };
  }

  /** checkout_pending → the final state, once. The request row moves last: the others look at it. */
  #move(p: Purchase, state: RequestState, reasons: readonly ReasonCode[], next: Next, at: string): D1PreparedStatementLike[] {
    const codes = [...new Set<ReasonCode>([...p.deal.reason_codes, ...reasons])];
    const db = this.deps.store.db;
    return [
      db.prepare("UPDATE requisitions SET state = ? WHERE requisition_id = ? AND state = 'checkout_pending'").bind(state, p.deal.requisition_id),
      db.prepare("UPDATE requests SET state = ?, reason_codes = ?, next = ?, updated_at = ? WHERE request_id = ? AND state = 'checkout_pending'").bind(state, JSON.stringify(codes), next, at, p.deal.request_id)
    ];
  }

  #receipt(p: Purchase, event: ReceiptDraft["event"], recorded_at: string, draft: Pick<ReceiptDraft, "checks"> & Partial<ReceiptDraft>, onlyIf: { select: string; values: string[] }): D1PreparedStatementLike {
    return this.deps.receipts.stage(
      p.scope,
      {
        receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
        request_id: p.deal.request_id,
        event,
        actor: ACTOR,
        amount: { amount_minor: p.total.amount_minor, currency: p.total.currency },
        versions: p.versions,
        recorded_at,
        synthetic: true,
        ...draft,
        subject: { requisition_id: p.deal.requisition_id, award_id: p.deal.award_id, ...(p.session_id !== undefined ? { checkout_session_id: p.session_id } : {}), ...draft.subject }
      },
      onlyIf
    );
  }

  /** One call to the supplier, sent once, with a deadline of our own. */
  async #ask(check: string, call: (signal: AbortSignal) => Promise<CheckoutReply>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<CheckoutReply>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: "unknown", detail: "no answer before the deadline" });
      }, check === "checkout.completed" ? this.deps.supplierTimeoutMs : Math.min(this.deps.supplierTimeoutMs, SHORT_CALL_MS));
    });
    try {
      const reply = await Promise.race([call(controller.signal).catch((e: unknown): CheckoutReply => ({ kind: "unknown", detail: String((e as Error)?.message ?? e) })), late]);
      if (reply.kind === "unknown") throw new Unknown(check, reply.detail);
      if (reply.kind === "denied") throw new Refused(check, reply.detail);
      return reply.checkout;
    } finally {
      clearTimeout(timer);
    }
  }

  async #webhookDecision(card_ref: string, waits: readonly number[] = DECISION_WAIT_MS) {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (const wait of waits) {
      const decision = await this.deps.payments.store.decisionForCard(card_ref);
      if (decision) return decision;
      await sleep(wait);
    }
    return this.deps.payments.store.decisionForCard(card_ref);
  }

  /** Best effort: D1 already refuses the nonce a second time, whatever happens here. */
  async #mirrorNonce(p: Purchase): Promise<void> {
    if (!this.deps.ledger || !p.mandate) return;
    try {
      const card = await this.deps.payments.store.cardByMandate(p.mandate.id);
      if (card?.state === "used") await this.deps.ledger.consume({ nonce: p.mandate.nonce, mandate_id: p.mandate.id, expires_at: p.mandate.expires_at });
    } catch (error) {
      console.error("authority: the suppliers' nonce ledger was not updated", (error as Error)?.message);
    }
  }
}
