/**
 * Payments tables in the authority's D1 database (migration 0003_payments.sql). Every statement the
 * webhook runs on its 2-second path is a single indexed read or one transaction.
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
  /** The network the card was minted on (migration 0004). */
  card_network: CardNetwork;
  created_at: string;
  updated_at: string;
}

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
    updated_at: r.updated_at as string
  };
}

export class PaymentsStore {
  constructor(readonly db: D1DatabaseLike) {}

  /**
   * Insert a card row only while its org's kill switch is off (missing org settings count as
   * engaged). Engage runs in one transaction, so a mint racing it either lands before the commit
   * (and is revoked and frozen by it) or writes nothing. Returns true when the row was written.
   */
  async insertCardIfNotKilled(card: CardRow): Promise<boolean> {
    const result = await this.db
      .prepare(
        "INSERT INTO payment_cards (card_ref, mandate_id, card_kind, org_id, request_id, nonce, amount_minor, currency, merchant_id, merchant_network_id, expires_at, expires_at_s, state, stripe_status, card_network, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM org_settings o WHERE o.org_id = ? AND o.kill_switch_active = 0)"
      )
      .bind(card.card_ref, card.mandate_id, card.card_kind, card.org_id, card.request_id, card.nonce, card.amount_minor, card.currency, card.merchant_id, card.merchant_network_id, card.expires_at, card.expires_at_s, card.state, card.stripe_status, card.card_network, card.created_at, card.updated_at, card.org_id)
      .run();
    return result.meta.changes === 1;
  }

  /** The org's kill switch flag (missing org settings count as engaged: fail closed). */
  async killSwitchActive(org_id: string): Promise<boolean> {
    const r = await this.db.prepare("SELECT kill_switch_active FROM org_settings WHERE org_id = ?").bind(org_id).first<Raw>();
    return r ? Number(r.kill_switch_active) !== 0 : true;
  }

  async cardByMandate(mandate_id: string): Promise<CardRow | null> {
    const r = await this.db.prepare("SELECT * FROM payment_cards WHERE mandate_id = ?").bind(mandate_id).first<Raw>();
    return r ? toCard(r) : null;
  }

  async card(card_ref: string): Promise<CardRow | null> {
    const r = await this.db.prepare("SELECT * FROM payment_cards WHERE card_ref = ?").bind(card_ref).first<Raw>();
    return r ? toCard(r) : null;
  }

  /** The card and its org's kill switch flag (missing org settings count as engaged: fail closed). */
  async cardForAuthorization(card_ref: string): Promise<CardWithFlags | null> {
    const r = await this.db
      .prepare("SELECT c.*, COALESCE(o.kill_switch_active, 1) AS kill_switch_active FROM payment_cards c LEFT JOIN org_settings o ON o.org_id = c.org_id WHERE c.card_ref = ?")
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
   * unexpired and its org's kill switch is off, and the nonce row is written once. Returns true only
   * when both happened in this call; any concurrent or later attempt gets false.
   */
  async consumeNonce(card: CardRow, nowIso: string, nowSeconds: number): Promise<boolean> {
    const results = (await this.db.batch([
      this.db
        .prepare(
          "UPDATE payment_cards SET state = 'used', updated_at = ? WHERE card_ref = ? AND nonce = ? AND state = 'open' AND expires_at_s > ? AND EXISTS (SELECT 1 FROM org_settings o WHERE o.org_id = payment_cards.org_id AND o.kill_switch_active = 0)"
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

  async killSwitch(org_id: string): Promise<KillSwitchState | null> {
    const r = await this.db.prepare("SELECT * FROM payment_kill_switch WHERE org_id = ?").bind(org_id).first<Raw>();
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

  /** Engage: flag on and every open mandate revoked, in one transaction. Returns how many were revoked. */
  async engage(org_id: string, actor_id: string, at: string, alsoCommit: D1PreparedStatementLike[] = []): Promise<{ revoked: number }> {
    const results = (await this.db.batch([
      this.db.prepare("UPDATE org_settings SET kill_switch_active = 1 WHERE org_id = ?").bind(org_id),
      this.db.prepare("UPDATE payment_cards SET state = 'revoked', updated_at = ? WHERE org_id = ? AND state = 'open'").bind(at, org_id),
      this.db
        .prepare(
          "INSERT INTO payment_kill_switch (org_id, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, 1, ?, ?, 0, 0, 0) ON CONFLICT (org_id) DO UPDATE SET active = 1, changed_at = excluded.changed_at, changed_by = excluded.changed_by, frozen_cards = 0, revoked_mandates = 0, elapsed_ms = 0, receipt_id = NULL"
        )
        .bind(org_id, at, actor_id),
      ...alsoCommit
    ])) as { meta: { changes?: number } }[];
    if (results[0]?.meta.changes !== 1) {
      throw new Error(`payments: no org settings for ${org_id}`);
    }
    return { revoked: results[1]?.meta.changes ?? 0 };
  }

  /** Release: flag off. Revoked mandates stay revoked; frozen cards stay frozen. */
  async release(org_id: string, actor_id: string, at: string, alsoCommit: D1PreparedStatementLike[] = []): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE org_settings SET kill_switch_active = 0 WHERE org_id = ?").bind(org_id),
      this.db
        .prepare(
          "INSERT INTO payment_kill_switch (org_id, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, 0, ?, ?, 0, 0, 0) ON CONFLICT (org_id) DO UPDATE SET active = 0, changed_at = excluded.changed_at, changed_by = excluded.changed_by, frozen_cards = 0, revoked_mandates = 0, elapsed_ms = 0, receipt_id = NULL"
        )
        .bind(org_id, at, actor_id),
      ...alsoCommit
    ]);
  }

  async recordKillSwitchResult(org_id: string, frozen_cards: number, revoked_mandates: number, elapsed_ms: number, receipt_id: string): Promise<void> {
    await this.db.prepare("UPDATE payment_kill_switch SET frozen_cards = ?, revoked_mandates = ?, elapsed_ms = ?, receipt_id = ? WHERE org_id = ?").bind(frozen_cards, revoked_mandates, elapsed_ms, receipt_id, org_id).run();
  }

  /** Add freezes confirmed by a retry (a replayed engage) to the recorded count. */
  async addFrozenCards(org_id: string, frozen_cards: number): Promise<void> {
    await this.db.prepare("UPDATE payment_kill_switch SET frozen_cards = frozen_cards + ? WHERE org_id = ?").bind(frozen_cards, org_id).run();
  }

  /**
   * Cards still active at their network for this org (to freeze). With a network, only that
   * network's cards: a card of the other network is declined by the webhook anyway (mode mismatch)
   * and can't be frozen from here.
   */
  async activeStripeCards(org_id: string, network?: CardNetwork): Promise<string[]> {
    const { results } = network
      ? await this.db.prepare("SELECT card_ref FROM payment_cards WHERE org_id = ? AND stripe_status = 'active' AND card_network = ?").bind(org_id, network).all<{ card_ref: string }>()
      : await this.db.prepare("SELECT card_ref FROM payment_cards WHERE org_id = ? AND stripe_status = 'active'").bind(org_id).all<{ card_ref: string }>();
    return results.map((r) => r.card_ref);
  }

  async setStripeStatus(card_ref: string, status: CardRow["stripe_status"], at: string): Promise<void> {
    await this.db.prepare("UPDATE payment_cards SET stripe_status = ?, updated_at = ? WHERE card_ref = ?").bind(status, at, card_ref).run();
  }
}
