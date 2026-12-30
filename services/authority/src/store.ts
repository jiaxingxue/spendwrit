/**
 * D1 access for the authority (schema in migrations/). Reads return plain objects; writes are
 * returned as prepared statements so the service can commit a whole step in one `batch`
 * (one transaction: all or nothing).
 */
import type { Category, CurrencyCode, IdentityCheck, OutcomeLevel, PayoutCheck, PolicyOutcome, ReasonCode, Requisition, RequestState, Timestamp, WriteAck, WriteAction } from "@spendwrit/contracts";
import type { DemoTest } from "./demo-tests.js";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import { purchaseCategories } from "./categories.js";

export type Next = "none" | "requester" | "manager" | "owner" | "receiver" | "reviewer" | "supplier" | "system";

export interface RequestRow {
  request_id: string;
  action: WriteAction;
  /** Null only on rows written before migration 0002. */
  org_id: string | null;
  body_hash: string;
  actor_id: string;
  requisition_id: string | null;
  receipt_id: string;
  state: RequestState;
  outcome: OutcomeLevel | null;
  reason_codes: ReasonCode[];
  next: Next | null;
  ack: WriteAck;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface RequisitionRow {
  requisition: Requisition;
  state: RequestState;
}

type Categories = [Category, ...Category[]];

/** Rows older than migration 0010 were all filed as "other": their description says what they are. */
function parseCategories(row: { description: string; categories: string | null }): Categories {
  return row.categories === null ? purchaseCategories([row.description], [undefined]) : (JSON.parse(row.categories) as Categories);
}

export interface SpendRow {
  requisition_id: string;
  request_id: string;
  org_id: string;
  category: Category;
  /** Every category the purchase is checked under. */
  categories: Categories;
  merchant_id: string | null;
  amount_minor: number;
  currency: CurrencyCode;
  requester_id: string;
  description: string;
  created_at: Timestamp;
  /** Sandbox demo run (tenant) the record belongs to; history and budget read one run only. */
  demo_run: string;
}

/** Demo run for sessions that carry no `run` claim. */
export const DEFAULT_DEMO_RUN = "default";

export interface OrgFlags {
  solo_mode: boolean;
  strict_owner: boolean;
  kill_switch_active: boolean;
}

export interface VendorRow {
  merchant_id: string;
  /** The registered name: what the sanctions check compares. */
  name: string;
  verified: boolean;
  agentfacts_valid: boolean;
  /** A result set by hand. The stricter of this and the sanctions list counts (service.ts). */
  ofac: "clear" | "grey_band" | "match";
  payout_details_changed: boolean;
}

export interface PriceReference {
  unit_minor: number;
  band_low_minor: number;
  band_high_minor: number;
  currency: CurrencyCode;
}

/** A purchase whose goods were confirmed as received (goods.ts, migration 0012). */
export interface GoodsReceiptRow {
  requisition_id: string;
  request_id: string;
  receipt_id: string;
  org_id: string;
  actor_id: string;
  ack: WriteAck;
  received_at: Timestamp;
}

/** Every request ID of a purchase, its goods confirmation included. Takes the requisition ID twice. */
export const PURCHASE_REQUEST_IDS = "SELECT request_id FROM requests WHERE requisition_id = ? UNION ALL SELECT request_id FROM goods_receipts WHERE requisition_id = ?";

type Raw = Record<string, unknown>;

function toRequestRow(r: Raw): RequestRow {
  return {
    request_id: r.request_id as string,
    action: r.action as WriteAction,
    org_id: (r.org_id as string | null) ?? null,
    body_hash: r.body_hash as string,
    actor_id: r.actor_id as string,
    requisition_id: (r.requisition_id as string | null) ?? null,
    receipt_id: r.receipt_id as string,
    state: r.state as RequestState,
    outcome: (r.outcome as OutcomeLevel | null) ?? null,
    reason_codes: JSON.parse(r.reason_codes as string) as ReasonCode[],
    next: (r.next as Next | null) ?? null,
    ack: JSON.parse(r.ack_json as string) as WriteAck,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string
  };
}

export class Store {
  constructor(readonly db: D1DatabaseLike) {}

  // ---------------------------------------------------------------- requests

  async getRequest(request_id: string): Promise<RequestRow | null> {
    const row = await this.db.prepare("SELECT * FROM requests WHERE request_id = ?").bind(request_id).first<Raw>();
    return row ? toRequestRow(row) : null;
  }

  insertRequest(row: Omit<RequestRow, "updated_at">): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO requests (request_id, action, org_id, body_hash, actor_id, requisition_id, receipt_id, state, outcome, reason_codes, next, ack_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(row.request_id, row.action, row.org_id, row.body_hash, row.actor_id, row.requisition_id, row.receipt_id, row.state, row.outcome, JSON.stringify(row.reason_codes), row.next, JSON.stringify(row.ack), row.created_at, row.created_at);
  }

  updateRequestState(request_id: string, state: RequestState, outcome: OutcomeLevel | null, reason_codes: readonly ReasonCode[], next: Next, at: Timestamp): D1PreparedStatementLike {
    return this.db.prepare("UPDATE requests SET state = ?, outcome = ?, reason_codes = ?, next = ?, updated_at = ? WHERE request_id = ?").bind(state, outcome, JSON.stringify(reason_codes), next, at, request_id);
  }

  /**
   * Stale-round recovery: a quote round still at quotes_requested (its background work died) becomes
   * outcome_unknown. Conditional on the state, so it is a no-op if the round finished meanwhile;
   * changes on the first statement = 1 means this call made the move.
   */
  expireQuoteRound(request_id: string, requisition_id: string, at: Timestamp): D1PreparedStatementLike[] {
    return [
      this.db.prepare("UPDATE requests SET state = 'outcome_unknown', outcome = NULL, reason_codes = ?, next = 'requester', updated_at = ? WHERE request_id = ? AND state = 'quotes_requested'").bind(JSON.stringify(["OUTCOME_UNKNOWN"]), at, request_id),
      this.db.prepare("UPDATE requisitions SET state = 'outcome_unknown' WHERE requisition_id = ? AND state = 'quotes_requested'").bind(requisition_id),
      this.db.prepare("UPDATE quote_requests SET state = 'outcome_unknown', updated_at = ? WHERE request_id = ? AND state = 'sent'").bind(at, request_id)
    ];
  }

  // ---------------------------------------------------------------- requisitions

  insertRequisition(r: Requisition, state: RequestState): D1PreparedStatementLike {
    return this.db
      .prepare(
        "INSERT INTO requisitions (requisition_id, request_id, receipt_id, org_id, requester_id, requester_role, source, items_json, budget_cap_minor, currency, need_by, delivery_postcode, category, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(r.requisition_id, r.request_id, r.receipt_id, r.org_id, r.requester.actor_id, r.requester.role, r.source, JSON.stringify(r.items), r.budget_cap.amount_minor, r.budget_cap.currency, r.need_by, r.delivery_postcode ?? null, r.category ?? "other", state, r.created_at);
  }

  async getRequisition(requisition_id: string): Promise<RequisitionRow | null> {
    const r = await this.db.prepare("SELECT * FROM requisitions WHERE requisition_id = ?").bind(requisition_id).first<Raw>();
    if (!r) {
      return null;
    }
    const requisition: Requisition = {
      requisition_id: r.requisition_id as string,
      request_id: r.request_id as string,
      receipt_id: r.receipt_id as Requisition["receipt_id"],
      org_id: r.org_id as string,
      requester: { actor_id: r.requester_id as Requisition["requester"]["actor_id"], role: r.requester_role as Requisition["requester"]["role"] },
      source: r.source as Requisition["source"],
      items: JSON.parse(r.items_json as string) as Requisition["items"],
      budget_cap: { amount_minor: r.budget_cap_minor as number, currency: r.currency as CurrencyCode },
      need_by: r.need_by as string,
      category: r.category as Category,
      created_at: r.created_at as string,
      contract_version: "1.0.0",
      synthetic: true
    };
    if (r.delivery_postcode !== null && r.delivery_postcode !== undefined) {
      requisition.delivery_postcode = r.delivery_postcode as string;
    }
    return { requisition, state: r.state as RequestState };
  }

  updateRequisitionState(requisition_id: string, state: RequestState): D1PreparedStatementLike {
    return this.db.prepare("UPDATE requisitions SET state = ? WHERE requisition_id = ?").bind(state, requisition_id);
  }

  /** Moves the requisition to quotes_requested only from an allowed state; changes = 0 means refused. */
  claimQuoteRound(requisition_id: string, allowed: readonly RequestState[]): D1PreparedStatementLike {
    return this.db.prepare(`UPDATE requisitions SET state = 'quotes_requested' WHERE requisition_id = ? AND state IN (${allowed.map(() => "?").join(", ")})`).bind(requisition_id, ...allowed);
  }

  // ---------------------------------------------------------------- goods received

  insertGoodsReceipt(row: GoodsReceiptRow): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO goods_receipts (requisition_id, request_id, receipt_id, org_id, actor_id, ack_json, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(row.requisition_id, row.request_id, row.receipt_id, row.org_id, row.actor_id, JSON.stringify(row.ack), row.received_at);
  }

  /** By the purchase, or by the confirmation's own request ID. */
  async goodsReceipt(by: { requisition_id: string } | { request_id: string }): Promise<GoodsReceiptRow | null> {
    const [column, value] = "requisition_id" in by ? ["requisition_id", by.requisition_id] : ["request_id", by.request_id];
    const row = await this.db.prepare(`SELECT * FROM goods_receipts WHERE ${column} = ?`).bind(value).first<Omit<GoodsReceiptRow, "ack"> & { ack_json: string }>();
    if (!row) return null;
    const { ack_json, ...rest } = row;
    return { ...rest, ack: JSON.parse(ack_json) as WriteAck };
  }

  /** Everyone who approved this purchase, in the inbox or in Slack. Empty when it needed no approval. */
  async approversOf(requisition_id: string): Promise<string[]> {
    return (await this.db.prepare("SELECT d.actor_id FROM approval_decisions d JOIN approval_cards c ON c.card_id = d.card_id WHERE c.requisition_id = ? AND d.decision = 'approved'").bind(requisition_id).all<{ actor_id: string }>()).results.map((r) => r.actor_id);
  }

  // ---------------------------------------------------------------- decisions

  insertDecision(outcome: PolicyOutcome, seq: number): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO decisions (decision_id, requisition_id, request_id, stage, outcome, outcome_json, evaluated_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(outcome.decision_id, outcome.requisition_id, outcome.request_id, outcome.stage, outcome.outcome, JSON.stringify(outcome), outcome.evaluated_at, seq);
  }

  async latestDecision(requisition_id: string): Promise<PolicyOutcome | null> {
    const row = await this.db.prepare("SELECT outcome_json FROM decisions WHERE requisition_id = ? ORDER BY seq DESC LIMIT 1").bind(requisition_id).first<{ outcome_json: string }>();
    return row ? (JSON.parse(row.outcome_json) as PolicyOutcome) : null;
  }

  async decisionCount(requisition_id: string): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE requisition_id = ?").bind(requisition_id).first<{ n: number }>();
    return row?.n ?? 0;
  }

  // ---------------------------------------------------------------- quotes and awards

  insertQuoteRequest(quote_request_id: string, request_id: string, requisition_id: string, merchant_id: string, at: Timestamp): D1PreparedStatementLike {
    return this.db.prepare("INSERT INTO quote_requests (quote_request_id, request_id, requisition_id, merchant_id, state, sent_at, updated_at) VALUES (?, ?, ?, ?, 'sent', ?, ?)").bind(quote_request_id, request_id, requisition_id, merchant_id, at, at);
  }

  async quoteRequestsFor(request_id: string): Promise<{ quote_request_id: string; merchant_id: string; state: string }[]> {
    return (await this.db.prepare("SELECT quote_request_id, merchant_id, state FROM quote_requests WHERE request_id = ? ORDER BY merchant_id").bind(request_id).all<{ quote_request_id: string; merchant_id: string; state: string }>()).results;
  }

  updateQuoteRequest(quote_request_id: string, state: "received" | "denied" | "outcome_unknown", at: Timestamp): D1PreparedStatementLike {
    return this.db.prepare("UPDATE quote_requests SET state = ?, updated_at = ? WHERE quote_request_id = ? AND state = 'sent'").bind(state, at, quote_request_id);
  }

  insertQuote(q: {
    quote_request_id: string;
    requisition_id: string;
    merchant_id: string;
    quote_id: string | null;
    quote_hash: string;
    jws: string;
    revised_jws: string | null;
    revised_quote_hash: string | null;
    final_total_minor: number | null;
    currency: string | null;
    compliant: boolean;
    reason_codes: readonly ReasonCode[];
    received_at: Timestamp;
    identity_check: IdentityCheck | null;
    agentfacts_jws: string | null;
    payout_check: PayoutCheck | null;
  }): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO quotes (quote_request_id, requisition_id, merchant_id, quote_id, quote_hash, jws, revised_jws, revised_quote_hash, final_total_minor, currency, compliant, reason_codes, received_at, identity_check, agentfacts_jws, payout_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(q.quote_request_id, q.requisition_id, q.merchant_id, q.quote_id, q.quote_hash, q.jws, q.revised_jws, q.revised_quote_hash, q.final_total_minor, q.currency, q.compliant ? 1 : 0, JSON.stringify(q.reason_codes), q.received_at, q.identity_check, q.agentfacts_jws, q.payout_check);
  }

  async compliantQuoteCount(requisition_id: string): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE requisition_id = ? AND compliant = 1").bind(requisition_id).first<{ n: number }>();
    return row?.n ?? 0;
  }

  insertAward(award_id: string, requisition_id: string, request_id: string, award: unknown, at: Timestamp): D1PreparedStatementLike {
    return this.db.prepare("INSERT INTO awards (award_id, requisition_id, request_id, award_json, awarded_at) VALUES (?, ?, ?, ?, ?)").bind(award_id, requisition_id, request_id, JSON.stringify(award), at);
  }

  async getAward(requisition_id: string): Promise<unknown> {
    const row = await this.db.prepare("SELECT award_json FROM awards WHERE requisition_id = ?").bind(requisition_id).first<{ award_json: string }>();
    return row ? JSON.parse(row.award_json) : null;
  }

  // ---------------------------------------------------------------- spend history, budget, flags, vendors

  insertSpend(s: SpendRow, active: boolean): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO spend_records (requisition_id, request_id, org_id, category, merchant_id, amount_minor, currency, requester_id, description, created_at, demo_run, active, categories) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(s.requisition_id, s.request_id, s.org_id, s.category, s.merchant_id, s.amount_minor, s.currency, s.requester_id, s.description, s.created_at, s.demo_run, active ? 1 : 0, JSON.stringify(s.categories));
  }

  updateSpend(requisition_id: string, merchant_id: string | null, amount_minor: number, active: boolean): D1PreparedStatementLike {
    return this.db.prepare("UPDATE spend_records SET merchant_id = ?, amount_minor = ?, active = ? WHERE requisition_id = ?").bind(merchant_id, amount_minor, active ? 1 : 0, requisition_id);
  }

  /** Active spend for an org's demo run created at or after `since` (the aggregator applies the exact window). */
  async recentSpend(org_id: string, demo_run: string, since: Timestamp): Promise<SpendRow[]> {
    return (await this.db.prepare("SELECT * FROM spend_records WHERE org_id = ? AND demo_run = ? AND active = 1 AND created_at >= ? ORDER BY created_at, requisition_id LIMIT 500").bind(org_id, demo_run, since).all<Omit<SpendRow, "categories"> & { categories: string | null }>()).results.map((row) => ({ ...row, categories: parseCategories(row) }));
  }

  /** Every category a requisition is checked under. */
  async categoriesOf(requisition: Requisition): Promise<Categories> {
    const row = await this.db.prepare("SELECT categories FROM spend_records WHERE requisition_id = ?").bind(requisition.requisition_id).first<{ categories: string | null }>();
    if (row?.categories) return JSON.parse(row.categories) as Categories;
    return purchaseCategories(requisition.items.map((i) => i.description), []);
  }

  /** The demo run a requisition was created in (its spend record's run). */
  async demoRunOf(requisition_id: string): Promise<string> {
    const row = await this.db.prepare("SELECT demo_run FROM spend_records WHERE requisition_id = ?").bind(requisition_id).first<{ demo_run: string }>();
    return row?.demo_run ?? DEFAULT_DEMO_RUN;
  }

  insertDemoTest(requisition_id: string, test: DemoTest): D1PreparedStatementLike {
    if (test === "payout_change") return this.db.prepare("INSERT INTO payout_tests (requisition_id) VALUES (?)").bind(requisition_id);
    return this.db.prepare("INSERT INTO demo_tests (requisition_id, test) VALUES (?, ?)").bind(requisition_id, test);
  }

  /** The test this purchase was created as, or null for a normal purchase. */
  async demoTest(requisition_id: string): Promise<DemoTest | null> {
    return (await this.db.prepare("SELECT test FROM demo_tests WHERE requisition_id = ? UNION ALL SELECT 'payout_change' FROM payout_tests WHERE requisition_id = ?").bind(requisition_id, requisition_id).first<{ test: DemoTest }>())?.test ?? null;
  }

  /** "Reset demo": the run's spend stops counting as history or budget use. Other runs are untouched. */
  deactivateDemoRun(org_id: string, demo_run: string): D1PreparedStatementLike {
    return this.db.prepare("UPDATE spend_records SET active = 0 WHERE org_id = ? AND demo_run = ? AND active = 1").bind(org_id, demo_run);
  }

  /**
   * The org's flags. With a demo run, kill_switch_active is also on while that run's own kill switch
   * is engaged (payments migration 0005_run_kill_switch); another run's switch never counts.
   */
  async orgFlags(org_id: string, demo_run: string | null = null): Promise<OrgFlags | null> {
    const r = await this.db
      .prepare("SELECT o.solo_mode, o.strict_owner, o.kill_switch_active, EXISTS (SELECT 1 FROM payment_run_kill_switch k WHERE k.org_id = o.org_id AND k.demo_run = ? AND k.active = 1) AS run_killed FROM org_settings o WHERE o.org_id = ?")
      .bind(demo_run ?? "", org_id)
      .first<Raw>();
    return r ? { solo_mode: r.solo_mode === 1, strict_owner: r.strict_owner === 1, kill_switch_active: r.kill_switch_active === 1 || (demo_run !== null && Number(r.run_killed) === 1) } : null;
  }

  /**
   * Budget left in a period: the period's budget minus awarded spend in it.
   * TODO(WS5, Day 5): count only committed spend (approved, paid) once payments land.
   */
  async budgetRemaining(org_id: string, demo_run: string, period: string, currency: CurrencyCode, excludeRequisition: string): Promise<number> {
    const budget = await this.db.prepare("SELECT amount_minor FROM budgets WHERE org_id = ? AND period = ? AND currency = ?").bind(org_id, period, currency).first<{ amount_minor: number }>();
    if (!budget) {
      return 0;
    }
    const spent = await this.db
      .prepare("SELECT COALESCE(SUM(s.amount_minor), 0) AS n FROM spend_records s JOIN awards a ON a.requisition_id = s.requisition_id WHERE s.org_id = ? AND s.demo_run = ? AND s.active = 1 AND s.currency = ? AND s.requisition_id != ? AND substr(a.awarded_at, 1, 4) = ? AND ((CAST(substr(a.awarded_at, 6, 2) AS INTEGER) + 2) / 3) = ?")
      .bind(org_id, demo_run, currency, excludeRequisition, period.slice(0, 4), Number(period.slice(6)))
      .first<{ n: number }>();
    return Math.max(0, budget.amount_minor - (spent?.n ?? 0));
  }

  async vendor(merchant_id: string): Promise<VendorRow | null> {
    const r = await this.db.prepare("SELECT * FROM vendors WHERE merchant_id = ?").bind(merchant_id).first<Raw>();
    return r ? { merchant_id, name: r.name as string, verified: r.verified === 1, agentfacts_valid: r.agentfacts_valid === 1, ofac: r.ofac as VendorRow["ofac"], payout_details_changed: r.payout_details_changed === 1 } : null;
  }

  async priceReference(category: Category): Promise<PriceReference | null> {
    return this.db.prepare("SELECT unit_minor, band_low_minor, band_high_minor, currency FROM price_references WHERE category = ?").bind(category).first<PriceReference>();
  }
}

/** Calendar quarter of a UTC timestamp, as the policy input's budget.period: 2027-Q1. */
export function quarterOf(timestamp: Timestamp): string {
  const year = timestamp.slice(0, 4);
  const month = Number(timestamp.slice(5, 7));
  return `${year}-Q${Math.floor((month - 1) / 3) + 1}`;
}
