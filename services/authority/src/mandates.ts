/**
 * Closed mandates in D1 (migration 0008): a summary, never the mandate itself. Used comes from the
 * mandate's card, so there is one record of it. MCP get_mandate reads from here.
 */
import type { MandateId } from "@spendwrit/contracts";
import type { MandateSource, MandateSummary } from "../mcp/src/sources.js";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import type { ReceiptScope } from "./receipts.js";

export interface MandateInsert {
  mandate_id: string;
  requisition_id: string;
  award_id: string;
  request_id: string;
  scope: ReceiptScope;
  checkout_session_id: string;
  complete_key: string;
  nonce: string;
  approved_action_digest: string;
  summary: MandateSummary;
  presentation_digest: string;
  at: string;
}

export class MandateStore implements MandateSource {
  readonly available = true;

  constructor(private readonly db: D1DatabaseLike) {}

  /** Written only while its purchase is still running, still counts as spend and no kill switch is on; changes = 0 means refused. */
  insert(m: MandateInsert): D1PreparedStatementLike {
    return this.db
      .prepare(
        "INSERT INTO mandates (mandate_id, requisition_id, award_id, request_id, org_id, demo_run, checkout_session_id, complete_key, nonce, approved_action_digest, summary_json, presentation_digest, state, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ? WHERE EXISTS (SELECT 1 FROM requests WHERE request_id = ? AND state = 'checkout_pending') AND EXISTS (SELECT 1 FROM org_settings WHERE org_id = ? AND kill_switch_active = 0) AND NOT EXISTS (SELECT 1 FROM payment_run_kill_switch WHERE org_id = ? AND demo_run = ? AND active = 1) AND EXISTS (SELECT 1 FROM spend_records WHERE requisition_id = ? AND active = 1)"
      )
      .bind(m.mandate_id, m.requisition_id, m.award_id, m.request_id, m.scope.org_id, m.scope.demo_run, m.checkout_session_id, m.complete_key, m.nonce, m.approved_action_digest, JSON.stringify(m.summary), m.presentation_digest, m.at, m.at, m.request_id, m.scope.org_id, m.scope.org_id, m.scope.demo_run, m.requisition_id);
  }

  /** After a refusal nothing may be charged later: the mandate and its unused card are both ended. */
  revoke(mandate_id: string, at: string): D1PreparedStatementLike[] {
    return [
      this.db.prepare("UPDATE payment_cards SET state = 'revoked', updated_at = ? WHERE mandate_id = ? AND state = 'open'").bind(at, mandate_id),
      this.db.prepare("UPDATE mandates SET state = 'revoked', updated_at = ? WHERE mandate_id = ? AND NOT EXISTS (SELECT 1 FROM payment_cards c WHERE c.mandate_id = mandates.mandate_id AND c.state = 'used')").bind(at, mandate_id)
    ];
  }

  /** The same, for whatever mandate the award has. */
  revokeForAward(award_id: string, at: string): D1PreparedStatementLike[] {
    return [
      this.db.prepare("UPDATE payment_cards SET state = 'revoked', updated_at = ? WHERE state = 'open' AND mandate_id IN (SELECT mandate_id FROM mandates WHERE award_id = ?)").bind(at, award_id),
      this.db.prepare("UPDATE mandates SET state = 'revoked', updated_at = ? WHERE award_id = ? AND NOT EXISTS (SELECT 1 FROM payment_cards c WHERE c.mandate_id = mandates.mandate_id AND c.state = 'used')").bind(at, award_id)
    ];
  }

  /** The mandate issued for an award, for a checkout picked up after its first run died. */
  async forAward(award_id: string): Promise<{ id: MandateId; nonce: string; expires_at: number; checkout_session_id: string } | null> {
    const r = await this.db.prepare("SELECT mandate_id, nonce, checkout_session_id, summary_json FROM mandates WHERE award_id = ?").bind(award_id).first<Record<string, string>>();
    return r ? { id: r.mandate_id as MandateId, nonce: r.nonce!, expires_at: (JSON.parse(r.summary_json!) as MandateSummary).exp, checkout_session_id: r.checkout_session_id! } : null;
  }

  /** The supplier's order for a mandate, recorded with the paid state. */
  setOrder(mandate_id: string, order_id: string, at: string): D1PreparedStatementLike {
    return this.db.prepare("UPDATE mandates SET order_id = ?, updated_at = ? WHERE mandate_id = ?").bind(order_id, at, mandate_id);
  }

  async get(mandate_id: string) {
    const r = await this.db
      .prepare("SELECT m.*, c.state AS card_state FROM mandates m LEFT JOIN payment_cards c ON c.mandate_id = m.mandate_id WHERE m.mandate_id = ?")
      .bind(mandate_id)
      .first<Record<string, string | null>>();
    if (!r) return null;
    return {
      mandate_id: r.mandate_id as MandateId,
      kind: "closed" as const,
      org_id: r.org_id!,
      demo_run: r.demo_run!,
      revoked: r.state === "revoked" || r.card_state === "revoked",
      consumed: r.card_state === "used",
      summary: JSON.parse(r.summary_json!) as MandateSummary,
      presentation_digest: r.presentation_digest!,
      approved_action_digest: r.approved_action_digest!
    };
  }
}
