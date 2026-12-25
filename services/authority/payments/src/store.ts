/**
 * Payments tables in the authority's D1 database (migrations 0003_payments.sql and
 * 0005_run_kill_switch.sql). Every statement the webhook runs on its 2-second path is a single
 * indexed read or one transaction.
 *
 * Kill switch scope: `run` null is the org-wide switch (payment_kill_switch and
 * org_settings.kill_switch_active, which every run obeys); a run ID is that demo run's own switch
 * (payment_run_kill_switch), which only that run's cards and requests obey. A card is killed when
 * either applies to it.
 */
import type { CardNetwork, CurrencyCode, KillSwitchState, WebhookDecision } from "@spendwrit/contracts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../../src/d1.js";

export type CardState = "open" | "used" | "revoked";

export interface CardRow {
  card_ref: string;
  mandate_id: string;
  card_kind: "single_use" | "velocity";
  org_id: string;
  request_id: string;
  nonce: string;
  amount_minor: number;
  currency: CurrencyCode;
  merchant_id: string;
  merchant_network_id: string;
  expires_at: string;
  expires_at_s: number;
  state: CardState;
  /** Status at the card's network (Stripe, or the simulated card network's record); inactive = frozen. */
  stripe_status: "active" | "inactive" | "canceled";
  /** The network the card was minted on (migration 0004_simulated_card_network). */
  card_network: CardNetwork;
  created_at: string;
  updated_at: string;
  /** The demo run the card was minted in ('default' when the session carried none). */
  demo_run: string;
  /** What the approver approved (migration 0006). Null only on rows written before it. */
  approved_action_digest: string | null;
}

/** Kill switch scope: null = org-wide; otherwise one demo run. */
export type KillScope = string | null;

/** SQL: the run's own switch is not engaged (org and run bound as two parameters). */
const RUN_NOT_KILLED = "NOT EXISTS (SELECT 1 FROM payment_run_kill_switch r WHERE r.org_id = ? AND r.demo_run = ? AND r.active = 1)";

/** A card with its org's kill switch flag, read in one query on the webhook path. */
export interface CardWithFlags extends CardRow {
  kill_switch_active: boolean;
}

type Raw = Record<string, unknown>;

function toCard(r: Raw): CardRow {
  return {
    card_ref: r.card_ref as string,
    mandate_id: r.mandate_id as string,
    card_kind: r.card_kind as CardRow["card_kind"],
    org_id: r.org_id as string,
    request_id: r.request_id as string,
    nonce: r.nonce as string,
    amount_minor: Number(r.amount_minor),
    currency: r.currency as CurrencyCode,
    merchant_id: r.merchant_id as string,
    merchant_network_id: r.merchant_network_id as string,
    expires_at: r.expires_at as string,
    expires_at_s: Number(r.expires_at_s),
    state: r.state as CardState,
    stripe_status: r.stripe_status as CardRow["stripe_status"],
    card_network: (r.card_network ?? "stripe_issuing_sandbox") as CardNetwork,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    demo_run: typeof r.demo_run === "string" ? r.demo_run : "default",
    approved_action_digest: (r.approved_action_digest as string | null | undefined) ?? null
  };
}

export class PaymentsStore {
  constructor(readonly db: D1DatabaseLike) {}

  /**
   * Insert a card row only while neither its org's nor its run's kill switch is on (missing org
   * settings count as engaged). Engage runs in one transaction, so a mint racing it either lands before the commit
   * (and is revoked and frozen by it) or writes nothing. Returns true when the row was written.
   */
  /** `also` runs in the same transaction, after the insert. */
  async insertCardIfNotKilled(card: CardRow, also: D1PreparedStatementLike[] = []): Promise<boolean> {
    const insert = this.db
      .prepare(
        "INSERT INTO payment_cards (card_ref, mandate_id, card_kind, org_id, request_id, nonce, amount_minor, currency, merchant_id, merchant_network_id, expires_at, expires_at_s, state, stripe_status, card_network, created_at, updated_at, demo_run, approved_action_digest) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM org_settings o WHERE o.org_id = ? AND o.kill_switch_active = 0) AND " + RUN_NOT_KILLED + " AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.mandate_id = ? AND m.state = 'revoked')"
      )
      .bind(card.card_ref, card.mandate_id, card.card_kind, card.org_id, card.request_id, card.nonce, card.amount_minor, card.currency, card.merchant_id, card.merchant_network_id, card.expires_at, card.expires_at_s, card.state, card.stripe_status, card.card_network, card.created_at, card.updated_at, card.demo_run, card.approved_action_digest, card.org_id, card.org_id, card.demo_run, card.mandate_id);
    const [result] = await this.db.batch([insert, ...also]);
    return (result as { meta: { changes: number } }).meta.changes === 1;
  }

  /**
   * Whether the kill switch applies: the org's flag, or with a run also that run's own switch
   * (missing org settings count as engaged: fail closed).
   */
  async killSwitchActive(org_id: string, run: KillScope = null): Promise<boolean> {
    const r = await this.db.prepare("SELECT kill_switch_active FROM org_settings WHERE org_id = ?").bind(org_id).first<Raw>();
    if (!r || Number(r.kill_switch_active) !== 0) return true;
    return run === null ? false : this.runKillSwitchActive(org_id, run);
  }

  /** Only the run's own switch (the org-wide flag is read separately). */
  async runKillSwitchActive(org_id: string, run: string): Promise<boolean> {
    const r = await this.db.prepare("SELECT active FROM payment_run_kill_switch WHERE org_id = ? AND demo_run = ?").bind(org_id, run).first<Raw>();
    return r ? Number(r.active) === 1 : false;
  }

  async cardByMandate(mandate_id: string): Promise<CardRow | null> {
    const r = await this.db.prepare("SELECT * FROM payment_cards WHERE mandate_id = ?").bind(mandate_id).first<Raw>();
    return r ? toCard(r) : null;
  }

  async card(card_ref: string): Promise<CardRow | null> {
    const r = await this.db.prepare("SELECT * FROM payment_cards WHERE card_ref = ?").bind(card_ref).first<Raw>();
    return r ? toCard(r) : null;
  }

  /**
   * The card and whether a kill switch applies to it: its org's flag or its run's own switch
   * (missing org settings count as engaged: fail closed).
   */
  async cardForAuthorization(card_ref: string): Promise<CardWithFlags | null> {
    const r = await this.db
      .prepare(
        "SELECT c.*, CASE WHEN COALESCE(o.kill_switch_active, 1) != 0 OR EXISTS (SELECT 1 FROM payment_run_kill_switch r WHERE r.org_id = c.org_id AND r.demo_run = c.demo_run AND r.active = 1) THEN 1 ELSE 0 END AS kill_switch_active FROM payment_cards c LEFT JOIN org_settings o ON o.org_id = c.org_id WHERE c.card_ref = ?"
      )
      .bind(card_ref)
      .first<Raw>();
    return r ? { ...toCard(r), kill_switch_active: Number(r.kill_switch_active) !== 0 } : null;
  }

  async merchantForNetwork(network_id: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT merchant_id FROM payment_merchants WHERE network_id = ?").bind(network_id).first<{ merchant_id: string }>();
    return r?.merchant_id ?? null;
  }

  /**
   * Atomic consume-once, in one D1 transaction: the card moves open → used only while its mandate is
   * unexpired and neither its org's nor its run's kill switch is on, and the nonce row is written once. Returns true only
   * when both happened in this call; any concurrent or later attempt gets false.
   */
  async consumeNonce(card: CardRow, nowIso: string, nowSeconds: number): Promise<boolean> {
    const results = (await this.db.batch([
      this.db
        .prepare(
          "UPDATE payment_cards SET state = 'used', updated_at = ? WHERE card_ref = ? AND nonce = ? AND state = 'open' AND expires_at_s > ? AND EXISTS (SELECT 1 FROM org_settings o WHERE o.org_id = payment_cards.org_id AND o.kill_switch_active = 0) AND NOT EXISTS (SELECT 1 FROM payment_run_kill_switch r WHERE r.org_id = payment_cards.org_id AND r.demo_run = payment_cards.demo_run AND r.active = 1)"
        )
        .bind(nowIso, card.card_ref, card.nonce, nowSeconds),
      this.db
        // Written only if the card is now used; a card used earlier already has its nonce row, so
        // the conflict leaves changes at 0 and the replay is refused.
        .prepare("INSERT INTO payment_nonces (nonce, mandate_id, consumed_at, expires_at_s) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM payment_cards WHERE card_ref = ? AND nonce = ? AND state = 'used') ON CONFLICT (nonce) DO NOTHING")
        .bind(card.nonce, card.mandate_id, nowIso, card.expires_at_s, card.card_ref, card.nonce)
    ])) as { meta: { changes?: number } }[];
    return results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1;
  }

  insertDecision(record: WebhookDecision): D1PreparedStatementLike {
    return this.db
      .prepare("INSERT INTO payment_webhook_decisions (record_id, authorization_ref, card_ref, decision, reason_code, record_json, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(record.record_id, record.authorization_ref, record.card_ref, record.decision, record.reason_code, JSON.stringify(record), record.decided_at);
  }

  async decisions(authorization_ref: string): Promise<WebhookDecision[]> {
    const { results } = await this.db.prepare("SELECT record_json FROM payment_webhook_decisions WHERE authorization_ref = ? ORDER BY decided_at, record_id").bind(authorization_ref).all<{ record_json: string }>();
    return results.map((r) => JSON.parse(r.record_json) as WebhookDecision);
  }

  // ---------------------------------------------------------------- kill switch

  /** The switch's own state: the org-wide row, or with a run that run's row (null if none yet). */
  async killSwitch(org_id: string, run: KillScope = null): Promise<KillSwitchState | null> {
    const r = run === null
      ? await this.db.prepare("SELECT * FROM payment_kill_switch WHERE org_id = ?").bind(org_id).first<Raw>()
      : await this.db.prepare("SELECT * FROM payment_run_kill_switch WHERE org_id = ? AND demo_run = ?").bind(org_id, run).first<Raw>();
    if (!r) return null;
    const state: KillSwitchState = {
      active: Number(r.active) === 1,
      changed_at: r.changed_at as string,
      changed_by: r.changed_by as KillSwitchState["changed_by"],
      frozen_cards: Number(r.frozen_cards),
      revoked_mandates: Number(r.revoked_mandates),
      elapsed_ms: Number(r.elapsed_ms)
    };
    if (typeof r.receipt_id === "string") state.receipt_id = r.receipt_id as KillSwitchState["receipt_id"] & string;
    return state;
  }

  /** Upsert of the switch's state row (org-wide, or the run's own). */
  private setState(org_id: string, run: KillScope, active: 0 | 1, at: string, actor_id: string): D1PreparedStatementLike {
    const reset = `active = ${active}, changed_at = excluded.changed_at, changed_by = excluded.changed_by, frozen_cards = 0, revoked_mandates = 0, elapsed_ms = 0, receipt_id = NULL`;
    return run === null
      ? this.db.prepare(`INSERT INTO payment_kill_switch (org_id, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, ${active}, ?, ?, 0, 0, 0) ON CONFLICT (org_id) DO UPDATE SET ${reset}`).bind(org_id, at, actor_id)
      : this.db.prepare(`INSERT INTO payment_run_kill_switch (org_id, demo_run, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, ?, ${active}, ?, ?, 0, 0, 0) ON CONFLICT (org_id, demo_run) DO UPDATE SET ${reset}`).bind(org_id, run, at, actor_id);
  }

  /**
   * Engage, in one transaction: the flag on and every open mandate in scope revoked (org-wide: the
   * org's flag and all its cards; a run: that run's switch and that run's cards only). The org must
   * have settings. Returns how many were revoked.
   */
  async engage(org_id: string, actor_id: string, at: string, alsoCommit: D1PreparedStatementLike[] = [], run: KillScope = null): Promise<{ revoked: number }> {
    const results = (await this.db.batch([
      run === null
        ? this.db.prepare("UPDATE org_settings SET kill_switch_active = 1 WHERE org_id = ?").bind(org_id)
        : // A run's engage leaves the org flag as it is; the no-op update only confirms the org exists.
          this.db.prepare("UPDATE org_settings SET kill_switch_active = kill_switch_active WHERE org_id = ?").bind(org_id),
      run === null
        ? this.db.prepare("UPDATE payment_cards SET state = 'revoked', updated_at = ? WHERE org_id = ? AND state = 'open'").bind(at, org_id)
        : this.revokeRunCards(org_id, run, at),
      this.setState(org_id, run, 1, at, actor_id),
      this.revokeMandates(org_id, run, at),
      ...alsoCommit
    ])) as { meta: { changes?: number } }[];
    if (results[0]?.meta.changes !== 1) {
      throw new Error(`payments: no org settings for ${org_id}`);
    }
    return { revoked: results[1]?.meta.changes ?? 0 };
  }

  /** Every open mandate (card) of one demo run revoked; never reopened. Used by engage and by "Reset demo". */
  revokeRunCards(org_id: string, run: string, at: string): D1PreparedStatementLike {
    return this.db.prepare("UPDATE payment_cards SET state = 'revoked', updated_at = ? WHERE org_id = ? AND demo_run = ? AND state = 'open'").bind(at, org_id, run);
  }

  /**
   * Every mandate in scope that has not paid for anything revoked, including one whose card is not
   * minted yet: insertCardIfNotKilled refuses a revoked mandate, even after a quick release.
   */
  revokeMandates(org_id: string, run: KillScope, at: string): D1PreparedStatementLike {
    const sql = "UPDATE mandates SET state = 'revoked', updated_at = ? WHERE org_id = ? AND state = 'issued' AND NOT EXISTS (SELECT 1 FROM payment_cards c WHERE c.mandate_id = mandates.mandate_id AND c.state = 'used')";
    return run === null ? this.db.prepare(sql).bind(at, org_id) : this.db.prepare(`${sql} AND demo_run = ?`).bind(at, org_id, run);
  }

  /** What a card for this merchant is locked to, or null for a merchant the network does not know. */
  async networkMerchant(merchant_id: string): Promise<{ network_id: string; category_code: string | null; country: string | null } | null> {
    return this.db.prepare("SELECT network_id, category_code, country FROM payment_merchants WHERE merchant_id = ?").bind(merchant_id).first();
  }

  /** The recorded webhook decision that says most about a card: its approval, else the latest decline. */
  async decisionForCard(card_ref: string): Promise<WebhookDecision | null> {
    const r = await this.db.prepare("SELECT record_json FROM payment_webhook_decisions WHERE card_ref = ? ORDER BY decision = 'approve' DESC, decided_at DESC, record_id DESC LIMIT 1").bind(card_ref).first<{ record_json: string }>();
    return r ? (JSON.parse(r.record_json) as WebhookDecision) : null;
  }

  /** Release: flag off (org-wide, or the run's own). Revoked mandates stay revoked; frozen cards stay frozen. */
  async release(org_id: string, actor_id: string, at: string, alsoCommit: D1PreparedStatementLike[] = [], run: KillScope = null): Promise<void> {
    await this.db.batch([
      ...(run === null ? [this.db.prepare("UPDATE org_settings SET kill_switch_active = 0 WHERE org_id = ?").bind(org_id)] : []),
      this.setState(org_id, run, 0, at, actor_id),
      ...alsoCommit
    ]);
  }

  private table(run: KillScope): { table: string; where: string; args: (org_id: string) => string[] } {
    return run === null
      ? { table: "payment_kill_switch", where: "org_id = ?", args: (org_id) => [org_id] }
      : { table: "payment_run_kill_switch", where: "org_id = ? AND demo_run = ?", args: (org_id) => [org_id, run] };
  }

  async recordKillSwitchResult(org_id: string, frozen_cards: number, revoked_mandates: number, elapsed_ms: number, receipt_id: string, run: KillScope = null): Promise<void> {
    const t = this.table(run);
    await this.db.prepare(`UPDATE ${t.table} SET frozen_cards = ?, revoked_mandates = ?, elapsed_ms = ?, receipt_id = ? WHERE ${t.where}`).bind(frozen_cards, revoked_mandates, elapsed_ms, receipt_id, ...t.args(org_id)).run();
  }

  /** Add freezes confirmed by a retry (a replayed engage) to the recorded count. */
  async addFrozenCards(org_id: string, frozen_cards: number, run: KillScope = null): Promise<void> {
    const t = this.table(run);
    await this.db.prepare(`UPDATE ${t.table} SET frozen_cards = frozen_cards + ? WHERE ${t.where}`).bind(frozen_cards, ...t.args(org_id)).run();
  }

  /**
   * Cards still active at their network in scope (the org's, or one run's) to freeze. With a
   * network, only that network's cards: a card of the other network is declined by the webhook
   * anyway (mode mismatch) and can't be frozen from here.
   */
  async activeStripeCards(org_id: string, run: KillScope = null, network?: CardNetwork): Promise<string[]> {
    let sql = "SELECT card_ref FROM payment_cards WHERE org_id = ? AND stripe_status = 'active'";
    const args: string[] = [org_id];
    if (run !== null) {
      sql += " AND demo_run = ?";
      args.push(run);
    }
    if (network) {
      sql += " AND card_network = ?";
      args.push(network);
    }
    const { results } = await this.db.prepare(sql).bind(...args).all<{ card_ref: string }>();
    return results.map((r) => r.card_ref);
  }

  async setStripeStatus(card_ref: string, status: CardRow["stripe_status"], at: string): Promise<void> {
    await this.db.prepare("UPDATE payment_cards SET stripe_status = ?, updated_at = ? WHERE card_ref = ?").bind(status, at, card_ref).run();
  }
}
