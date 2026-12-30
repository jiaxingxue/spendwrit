/**
 * Where a supplier is paid (migration 0015). A changed account is how invoice fraud works, so:
 *
 *   - Before an award and again before payment, the supplier is asked for its payout details. It
 *     signs them with its quote key, under a type label of their own, for this one reading.
 *   - They are compared with what this buyer last accepted. If they differ, the purchase waits for
 *     the owner, who confirms with a passkey that they checked the change with the supplier another
 *     way (approvals.ts). A manager can't release it.
 *   - Details that can't be read, or don't verify, stop the purchase from that supplier.
 *
 * The references are synthetic. No bank account is involved and no money moves by them.
 */
import type { PayoutCheck, PublicJwk, ReceiptCheck, Supplier } from "@spendwrit/contracts";
import { jcs } from "@spendwrit/policy-guard";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import type { ReceiptScope } from "./receipts.js";
import { parseJsonObject, sha256b64uOf, verifyCompact } from "./supplier-files.js";

/** A supplier's answer, not verified yet, and the reading it was asked for. */
export interface PayoutAnswer {
  jws: string;
  read_id: string;
}
export interface PayoutDetails {
  account_ref: string;
  changed_at: string;
}
export interface PayoutReading {
  result: PayoutCheck;
  /** The verified answer, and what this buyer had accepted. Null when the answer is no use. */
  details: (PayoutDetails & PayoutAnswer & { known_ref: string }) | null;
  checks: ReceiptCheck[];
}

const ACCOUNT_REF = /^[A-Z0-9-]{8,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** An answer is judged only after all quotes are in. */
const MAX_AGE_S = 300;
const CLOCK_SKEW_S = 60;

/** What receipts and the owner's passkey cover, instead of the details themselves. */
export const payoutDigest = (merchant_id: string, account_ref: string): Promise<string> => sha256b64uOf(jcs({ merchant_id, account_ref }));

/**
 * Is the answer signed by this supplier, about itself, for this reading, and is it still what
 * `known_ref` says? `quote_kid` is the key that signed the quote.
 */
export async function readPayout(answer: PayoutAnswer | null, keys: readonly PublicJwk[], supplier: Supplier, quote_kid: string, known_ref: string | null, now_ms: number): Promise<PayoutReading> {
  const checks: ReceiptCheck[] = [];
  const fail = (check: string, result: PayoutCheck): PayoutReading => ({ result, details: null, checks: [...checks, { check, result: "fail" as const, reason_code: "PAYOUT_DETAILS_UNVERIFIED" as const }] });
  if (!answer) return fail("payout.read", "unreadable");
  checks.push({ check: "payout.read", result: "pass" });
  const verdict = await verifyCompact(answer.jws, "spendwrit-payout+jws", keys.filter((k) => k.kid === quote_kid));
  if (!verdict.ok) return fail("payout.signature", "bad_signature");
  checks.push({ check: "payout.signature", result: "pass" });
  const { merchant_id, account_ref, changed_at, read_id, iat, synthetic } = parseJsonObject(verdict.payload) ?? {};
  const age = Math.floor(now_ms / 1000) - (Number.isSafeInteger(iat) ? (iat as number) : NaN);
  // Without anything on record there is nothing to compare with, so nothing is accepted.
  if (known_ref === null || merchant_id !== supplier.merchant_id || read_id !== answer.read_id || synthetic !== true || typeof account_ref !== "string" || !ACCOUNT_REF.test(account_ref) || typeof changed_at !== "string" || !TIMESTAMP.test(changed_at) || Number.isNaN(Date.parse(changed_at)) || !(age >= -CLOCK_SKEW_S && age <= MAX_AGE_S)) {
    return fail("payout.details", "wrong_details");
  }
  checks.push({ check: "payout.details", result: "pass" });
  const same = account_ref === known_ref;
  checks.push({ check: "payout.unchanged", result: same ? "pass" : "fail", ...(same ? {} : { reason_code: "PAYEE_CHANGE_HOLD" }) });
  return { result: same ? "same" : "changed", details: { account_ref, changed_at, known_ref, ...answer }, checks };
}

export class Payouts {
  constructor(private readonly db: D1DatabaseLike) {}

  /**
   * What this buyer accepts for a purchase: the change the owner confirmed for it, else the newest
   * one confirmed in this run outside a test, else the details the supplier was listed with.
   */
  async accepted(scope: ReceiptScope, requisition_id: string, merchant_id: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT account_ref FROM (
           SELECT account_ref, CASE WHEN requisition_id = ? THEN 0 ELSE 1 END AS rank, rowid AS n FROM payout_confirmations
            WHERE org_id = ? AND demo_run = ? AND merchant_id = ? AND (requisition_id = ? OR is_test = 0)
           UNION ALL SELECT account_ref, 2, 0 FROM supplier_payouts WHERE org_id = ? AND merchant_id = ?
         ) ORDER BY rank, n DESC LIMIT 1`
      )
      .bind(requisition_id, scope.org_id, scope.demo_run, merchant_id, requisition_id, scope.org_id, merchant_id)
      .first<{ account_ref: string }>();
    return row?.account_ref ?? null;
  }

  /** Verify an answer and compare it with what is accepted. */
  async check(scope: ReceiptScope, requisition_id: string, supplier: Supplier, answer: PayoutAnswer | null, keys: readonly PublicJwk[], quote_kid: string, now_ms: number): Promise<PayoutReading> {
    return readPayout(answer, keys, supplier, quote_kid, await this.accepted(scope, requisition_id, supplier.merchant_id), now_ms);
  }

  /**
   * Did the newest answer for a purchase show a change that nobody has confirmed? An answer that was
   * no change when it was read stays none, also when the owner has since confirmed newer details on
   * another purchase: the supplier is asked again before payment.
   */
  async changed(scope: ReceiptScope, requisition_id: string, merchant_id: string): Promise<boolean> {
    const last = await this.db.prepare("SELECT account_ref, known_ref FROM payout_reads WHERE requisition_id = ? AND merchant_id = ? ORDER BY rowid DESC LIMIT 1").bind(requisition_id, merchant_id).first<{ account_ref: string; known_ref: string }>();
    return last !== null && last.account_ref !== last.known_ref && last.account_ref !== (await this.accepted(scope, requisition_id, merchant_id));
  }

  insertRead(requisition_id: string, merchant_id: string, stage: "award" | "payment", { read_id, account_ref, known_ref, jws }: NonNullable<PayoutReading["details"]>, at: string): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO payout_reads (read_id, requisition_id, merchant_id, stage, account_ref, known_ref, jws, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(read_id, requisition_id, merchant_id, stage, account_ref, known_ref, jws, at);
  }

  confirm(c: { card_id: string; requisition_id: string; scope: ReceiptScope; merchant_id: string; account_ref: string; is_test: boolean; actor_id: string; receipt_id: string; at: string }): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO payout_confirmations (card_id, requisition_id, org_id, demo_run, merchant_id, account_ref, is_test, actor_id, receipt_id, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(c.card_id, c.requisition_id, c.scope.org_id, c.scope.demo_run, c.merchant_id, c.account_ref, c.is_test ? 1 : 0, c.actor_id, c.receipt_id, c.at);
  }
}
