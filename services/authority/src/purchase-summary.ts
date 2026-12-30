/**
 * GET /api/requests/{request_id}/purchase (contracts purchase-summary.json): what a purchase is, for
 * the purchase status and the approval card to show in words. Display only: nothing here decides,
 * is signed or is read by a decision.
 *
 * Any request ID of the purchase works. The caller needs a session of the same org and demo run;
 * anything else answers 404, like an unknown ID.
 */
import { CONTRACT_VERSION, type Award, type CurrencyCode, type IdentityCheck, type PayoutCheck, type PurchaseQuote, type PurchaseSummary, type ReasonCode, type ReceiptEvent, type ReceiptId, type SanctionsList } from "@spendwrit/contracts";
import { ProblemError } from "./http.js";
import { REQUEST_ID_PATTERN } from "./ids.js";
import { signedDeliveryDate } from "./quotes.js";
import type { ReceiptLog } from "./receipts.js";
import type { Persona } from "./session.js";
import { DEFAULT_DEMO_RUN, PURCHASE_REQUEST_IDS, type Store } from "./store.js";
import { SUPPLIER_DIRECTORY } from "./suppliers.js";

interface QuoteRow {
  request_id: string;
  merchant_id: string;
  state: "sent" | "received" | "denied" | "outcome_unknown";
  jws: string | null;
  revised_jws: string | null;
  final_total_minor: number | null;
  currency: CurrencyCode | null;
  compliant: number | null;
  reason_codes: string | null;
  identity_check: IdentityCheck | null;
  payout_check: PayoutCheck | null;
}

function toQuote(row: QuoteRow, chosen: string | null, stopped: boolean): PurchaseQuote | null {
  const supplier = Object.values(SUPPLIER_DIRECTORY).find((s) => s.merchant_id === row.merchant_id);
  if (!supplier) return null;
  const reason_codes = JSON.parse(row.reason_codes ?? "[]") as ReasonCode[];
  // A round that stopped with no known outcome waits for nobody any more.
  if (row.state === "outcome_unknown" || (row.state === "sent" && stopped)) return { supplier, status: "no_answer", reason_codes: ["OUTCOME_UNKNOWN"] };
  if (row.state === "sent") return { supplier, status: "waiting", reason_codes };
  if (row.state === "denied") return { supplier, status: "refused", reason_codes: ["QUOTE_REQUEST_DENIED"] };
  const quote: PurchaseQuote = { supplier, status: row.compliant !== 1 ? "excluded" : row.merchant_id === chosen ? "chosen" : "not_chosen", reason_codes };
  if (row.identity_check !== null) quote.identity_check = row.identity_check;
  if (row.payout_check !== null) quote.payout_check = row.payout_check;
  // The total is stored only for a quote whose signature was verified, so the date is read only then too.
  if (row.final_total_minor !== null && row.currency !== null) {
    quote.total = { amount_minor: row.final_total_minor, currency: row.currency };
    const delivery_by = signedDeliveryDate(row.revised_jws ?? row.jws ?? "");
    if (delivery_by) quote.delivery_by = delivery_by;
  }
  return quote;
}

/** Chosen first, then usable quotes, then the rest; the cheapest first within each. */
const ORDER: Record<PurchaseQuote["status"], number> = { chosen: 0, not_chosen: 1, waiting: 2, excluded: 3, refused: 4, no_answer: 5 };
const byRank = (a: PurchaseQuote, b: PurchaseQuote) => ORDER[a.status] - ORDER[b.status] || (a.total?.amount_minor ?? Infinity) - (b.total?.amount_minor ?? Infinity) || a.supplier.merchant_id.localeCompare(b.supplier.merchant_id);

export async function purchaseSummary(store: Store, receipts: ReceiptLog, persona: Persona, request_id: string): Promise<PurchaseSummary> {
  const missing = () => new ProblemError("notFound", { detail: "No purchase for that request." });
  const request = REQUEST_ID_PATTERN.test(request_id) ? ((await store.getRequest(request_id)) ?? (await store.goodsReceipt({ request_id }))) : null;
  const found = request?.requisition_id ? await store.getRequisition(request.requisition_id) : null;
  if (!found) throw missing();
  const { requisition } = found;
  const { requisition_id, org_id } = requisition;
  const demo_run = persona.demo_run ?? DEFAULT_DEMO_RUN;
  if (org_id !== persona.org_id || (await store.demoRunOf(requisition_id)) !== demo_run) throw missing();

  const rows = (
    await store.db
      .prepare("SELECT r.request_id, r.merchant_id, r.state, q.jws, q.revised_jws, q.final_total_minor, q.currency, q.compliant, q.reason_codes, q.identity_check, q.payout_check FROM quote_requests r LEFT JOIN quotes q ON q.quote_request_id = r.quote_request_id WHERE r.request_id = (SELECT request_id FROM quote_requests WHERE requisition_id = ? ORDER BY sent_at DESC, rowid DESC LIMIT 1)")
      .bind(requisition_id)
      .all<QuoteRow>()
  ).results;
  const award = (await store.getAward(requisition_id)) as Award | null;
  const chosen = award && award.request_id === rows[0]?.request_id ? award.supplier.merchant_id : null;

  const stopped = rows.length > 0 && (await store.getRequest(rows[0]!.request_id))?.state === "outcome_unknown";

  // Seal what is queued first, so that the newest receipt named here is the one the Verifier shows.
  await receipts.flush({ org_id, demo_run });
  const newest = (event?: ReceiptEvent) =>
    store.db
      .prepare(`SELECT receipt_id, event, recorded_at FROM receipts WHERE request_id IN (${PURCHASE_REQUEST_IDS}) AND org_id = ? AND demo_run = ?${event ? " AND event = ?" : ""} ORDER BY seq DESC LIMIT 1`)
      .bind(requisition_id, requisition_id, org_id, demo_run, ...(event ? [event] : []))
      .first<{ receipt_id: ReceiptId; event: ReceiptEvent; recorded_at: string }>();
  const latest = await newest();
  // The goods can be confirmed after the purchase was entered in the books, or before.
  const ledger = await newest("ledger_synced");

  // As signed: the newest receipt that chose a supplier, else a quote's, one with entries first.
  const screened = (
    await store.db
      .prepare(`SELECT json_extract(receipt_json, '$.sanctions_list') AS list FROM receipts WHERE request_id = ? AND org_id = ? AND demo_run = ? AND event IN ('checkout_signed', 'award_made', 'quote_received') AND list IS NOT NULL ORDER BY event = 'checkout_signed' DESC, event = 'award_made' DESC, json_extract(list, '$.entries') IS NOT NULL DESC, seq DESC LIMIT 1`)
      .bind(rows[0]?.request_id ?? "", org_id, demo_run)
      .first<{ list: string }>()
  )?.list;

  const checked = (await store.latestDecision(requisition_id))?.versions.model_version ?? "none";

  return {
    request_id,
    requisition_id,
    items: requisition.items.map(({ description, quantity, requirements }) => ({ description, quantity, requirements })),
    budget_cap: requisition.budget_cap,
    need_by: requisition.need_by,
    quotes: rows.map((r) => toQuote(r, chosen, stopped)).filter((q) => q !== null).sort(byRank),
    ...(latest ? { newest_receipt: { receipt_id: latest.receipt_id, event: latest.event, recorded_at: latest.recorded_at } } : {}),
    ...(ledger ? { ledger_receipt_id: ledger.receipt_id } : {}),
    ...(checked !== "none" ? { outside_check_version: checked } : {}),
    ...(screened ? { sanctions_list: JSON.parse(screened) as SanctionsList } : {}),
    contract_version: CONTRACT_VERSION,
    synthetic: true
  };
}
