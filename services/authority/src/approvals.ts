/**
 * The approver inbox (contracts openapi/authority.yaml listApprovals, getApprovalCard,
 * decideApproval). Slack (slack.ts) calls the same `decide`.
 *
 *   - A card is built only from fields the supplier signed and the policy decision. The agent's note
 *     is labelled as such and decides nothing.
 *   - The server decides who may approve: the role the policy asked for, never the requester
 *     (Cedar's separation-of-duties rules run again at the decision), whatever the browser shows.
 *   - The approver names the decision digest they saw. A different one is refused (409).
 *   - The rules run again when someone approves. If they would now block, or ask for a higher role
 *     or a passkey, or found something new to review, the approval is refused.
 *   - Exactly one decision per card, and none after it expires. Waiting costs nothing: a card is
 *     pending until a decision or its expiry time, whichever comes first, so no timer has to fire.
 *   - A card about changed payout details (payout.ts) is approved only by an owner who also says that
 *     they checked the change with the supplier another way. The passkey covers the new details.
 *   - An approval is signed with the approval key over the digest of exactly what was approved.
 *
 *   - A card that needs a passkey is approved only on the site, by the owner, with a registered device's
 *     answer for exactly this card (passkeys.ts). Slack can't give one. The passkey is asked for last:
 *     it never makes up for a rule that says no.
 *
 * Solo mode's waiting time is not built, so a card that depends on it can be denied but not approved.
 */
import type { ApprovalAction, ApprovalCard, ApproverSignature, Money, OutcomeLevel, PolicyOutcome, ReasonCode, ReceiptId, RequestState, Role, Supplier, Timestamp, WriteAck } from "@spendwrit/contracts";
import { CONTRACT_VERSION, REASON_CODE_CATALOGUE } from "@spendwrit/contracts";
import { approvedActionDigest, approvedActionFromCard, signApproval, type ReceiptDraft } from "@spendwrit/receipts";
import { jcs } from "@spendwrit/policy-guard";
import { isUniqueViolation, type D1PreparedStatementLike } from "./d1.js";
import { ProblemError } from "./http.js";
import { ID_PATTERN, type IdSource } from "./ids.js";
import { sha256b64uOf } from "./quotes.js";
import type { Passkeys, PasskeyUse, StepUpChallenge } from "./passkeys.js";
import { payoutDigest, type Payouts } from "./payout.js";
import type { ReceiptLog, ReceiptScope } from "./receipts.js";
import type { Persona } from "./session.js";
import { sanctionsCheck, unseenEntries, type Screening } from "./sanctions.js";
import type { SigningKeys } from "./signing-keys.js";
import { DEFAULT_DEMO_RUN, type Next, type Store } from "./store.js";
import { validateApprovalAction } from "./validate.js";

/** A card waits at most this long, and never past the supplier's own quote expiry. */
export const APPROVAL_TTL_MS = 72 * 3_600_000;

type RequiredRole = ApprovalCard["gate"]["required_approver_role"];
export type CardStatus = ApprovalCard["status"];
export type StoredCard = Omit<ApprovalCard, "status">;

/** Who may act on a card, by the role the policy asked for. No persona is a reviewer: the owner reviews. */
const MAY_DECIDE: Record<RequiredRole, readonly Role[]> = { manager: ["manager", "owner", "solo_owner"], owner: ["owner", "solo_owner"], reviewer: ["owner", "solo_owner"] };
const REQUIRED_ROLE: Partial<Record<OutcomeLevel, RequiredRole>> = { NEEDS_MANAGER: "manager", NEEDS_OWNER: "owner", ESCALATE_REVIEW: "reviewer" };
const RANK: Record<OutcomeLevel, number> = { APPROVE_WITHIN_LIMIT: 0, NEEDS_MANAGER: 1, NEEDS_OWNER: 2, ESCALATE_REVIEW: 3, BLOCK: 4 };
/** Findings that a person has to look at. */
const REVIEW_CODES: ReadonlySet<string> = new Set(REASON_CODE_CATALOGUE.filter((e) => e.outcome === "ESCALATE_REVIEW").map((e) => e.code));
const CLOSED_REASON: Record<Exclude<CardStatus, "pending">, ReasonCode> = { approved: "APPROVAL_GRANTED", denied: "APPROVAL_DENIED", expired: "APPROVAL_EXPIRED" };
const LIST_LIMIT = 50;

function iso(ms: number): Timestamp {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface CardInput {
  card_id: string;
  request_id: string;
  award_id: string;
  /** From the awarded quote after its signature was verified. */
  signed: { supplier: Supplier; total: Money; lines: readonly { sku: string; title: string; quantity: number; unit_amount: Money }[]; quote_hash: string; signer_kid: string; valid_until: string };
  decision: PolicyOutcome;
  requester_id: string;
  /** What the requester's agent asked for. Shown collapsed as "agent's note, not verified". */
  note: string;
  /** The supplier's payout details differ from those accepted before. */
  payout_change?: NonNullable<ApprovalCard["payout_change"]>;
  created_ms: number;
}

/** The card for an award that needs someone's approval; null when the decision asks for nobody. */
export function buildCard(input: CardInput): StoredCard | null {
  const role = REQUIRED_ROLE[input.decision.outcome];
  if (!role) return null;
  return {
    card_id: input.card_id,
    request_id: input.request_id,
    award_id: input.award_id,
    signed_fields: {
      payee: input.signed.supplier,
      amount: input.signed.total,
      lines: input.signed.lines.map(({ sku, title, quantity, unit_amount }) => ({ sku, title, quantity, unit_amount })),
      quote_hash: input.signed.quote_hash,
      signer_kid: input.signed.signer_kid
    },
    gate: {
      outcome: input.decision.outcome,
      reason_codes: input.decision.reason_codes,
      required_approver_role: role,
      step_up_required: input.decision.step_up_required,
      requester_id: input.requester_id as ApprovalCard["gate"]["requester_id"],
      decision_digest: input.decision.decision_digest
    },
    ...(input.payout_change ? { payout_change: input.payout_change } : {}),
    agent_note: { label: "agent's note, not verified", collapsed: true, text: input.note.slice(0, 2000) },
    created_at: iso(input.created_ms),
    expires_at: iso(Math.min(input.created_ms + APPROVAL_TTL_MS, Date.parse(input.signed.valid_until))),
    contract_version: CONTRACT_VERSION,
    synthetic: true
  };
}

export function cardDigest(card: StoredCard): Promise<string> {
  return approvedActionDigest(approvedActionFromCard(card as ApprovalCard));
}

/** What the owner's passkey answers for: the card, and the new payout details if it has any. */
async function stepUpDigest(card: StoredCard): Promise<string> {
  const digest = await cardDigest(card);
  return card.payout_change ? sha256b64uOf(JSON.stringify([digest, await changeDigest(card)])) : digest;
}

/** The new payout details a card asks about. */
const changeDigest = (card: StoredCard) => payoutDigest(card.signed_fields.payee.merchant_id, card.payout_change!.now);

/**
 * The digest a denial carries: the same quote and decision with nothing approved (no lines, zero
 * amount). The contract wants an approver signature on every approval_decided receipt; signing the
 * real action's digest on a denial would create a signature that reads as an approval.
 */
export function denialDigest(card: StoredCard): Promise<string> {
  const action = approvedActionFromCard(card as ApprovalCard);
  return approvedActionDigest({ ...action, amount: { ...action.amount, amount_minor: 0 }, lines: [] });
}

export interface CardRow {
  card: StoredCard;
  requisition_id: string;
  org_id: string;
  demo_run: string;
  approved_action_digest: string;
  status: CardStatus;
  decided: { decision: Exclude<CardStatus, "pending">; approver_signature: ApproverSignature | null; receipt_id: string | null; decided_at: Timestamp } | null;
}

export class ApprovalStore {
  constructor(private readonly core: Store) {}

  /**
   * `nth` is 1 for the award's own card. A purchase held again just before payment gets another
   * card for the same award; the award_id column holds one card each, so it is numbered there.
   */
  insert(card: StoredCard, x: { requisition_id: string; scope: ReceiptScope; approved_action_digest: string; nth?: number }): D1PreparedStatementLike {
    return this.core.db
      .prepare("INSERT INTO approval_cards (card_id, requisition_id, award_id, request_id, org_id, demo_run, requester_id, required_role, decision_digest, approved_action_digest, card_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(card.card_id, x.requisition_id, x.nth && x.nth > 1 ? `${card.award_id}:${x.nth}` : card.award_id, card.request_id, x.scope.org_id, x.scope.demo_run, card.gate.requester_id, card.gate.required_approver_role, card.gate.decision_digest, x.approved_action_digest, JSON.stringify(card), card.created_at, card.expires_at);
  }

  static readonly #SELECT = "SELECT c.*, d.decision, d.approver_signature_json, d.receipt_id AS decision_receipt_id, d.decided_at FROM approval_cards c LEFT JOIN approval_decisions d ON d.card_id = c.card_id";

  #row(r: Record<string, unknown>, now_ms: number): CardRow {
    const card = JSON.parse(r.card_json as string) as StoredCard;
    const decision = (r.decision as Exclude<CardStatus, "pending"> | null) ?? null;
    return {
      card,
      requisition_id: r.requisition_id as string,
      org_id: r.org_id as string,
      demo_run: r.demo_run as string,
      approved_action_digest: r.approved_action_digest as string,
      status: decision ?? (Date.parse(card.expires_at) <= now_ms ? "expired" : "pending"),
      decided: decision && { decision, approver_signature: r.approver_signature_json ? (JSON.parse(r.approver_signature_json as string) as ApproverSignature) : null, receipt_id: (r.decision_receipt_id as string | null) ?? null, decided_at: r.decided_at as Timestamp }
    };
  }

  async get(scope: ReceiptScope, card_id: string, now_ms: number): Promise<CardRow | null> {
    const r = await this.core.db.prepare(`${ApprovalStore.#SELECT} WHERE c.card_id = ? AND c.org_id = ? AND c.demo_run = ?`).bind(card_id, scope.org_id, scope.demo_run).first();
    return r ? this.#row(r, now_ms) : null;
  }

  /** A card by its ID alone, for callers that act on the card's own run (slack.ts). Never for a persona's request. */
  async byId(card_id: string, now_ms: number): Promise<CardRow | null> {
    const r = await this.core.db.prepare(`${ApprovalStore.#SELECT} WHERE c.card_id = ?`).bind(card_id).first();
    return r ? this.#row(r, now_ms) : null;
  }

  async countFor(requisition_id: string): Promise<number> {
    return (await this.core.db.prepare("SELECT COUNT(*) AS n FROM approval_cards WHERE requisition_id = ?").bind(requisition_id).first<{ n: number }>())?.n ?? 0;
  }

  /** The purchase's newest card. */
  async forRequisition(requisition_id: string, now_ms: number): Promise<CardRow | null> {
    const r = await this.core.db.prepare(`${ApprovalStore.#SELECT} WHERE c.requisition_id = ? ORDER BY c.rowid DESC LIMIT 1`).bind(requisition_id).first();
    return r ? this.#row(r, now_ms) : null;
  }

  /** Cards with this status, not asked for by `not_requester`, newest first. Record expiries first. */
  async list(scope: ReceiptScope, status: CardStatus, roles: readonly RequiredRole[], not_requester: string, now_ms: number): Promise<CardRow[]> {
    const { results } = await this.core.db
      .prepare(`${ApprovalStore.#SELECT} WHERE c.org_id = ? AND c.demo_run = ? AND COALESCE(d.decision, 'pending') = ? AND c.required_role IN (${roles.map(() => "?").join(", ")}) AND c.requester_id != ? ORDER BY c.created_at DESC, c.card_id LIMIT ?`)
      .bind(scope.org_id, scope.demo_run, status, ...roles, not_requester, LIST_LIMIT)
      .all();
    return results.map((r) => this.#row(r, now_ms));
  }

  /** Record every expiry that is due in a run. */
  async recordExpired(scope: ReceiptScope, now_ms: number): Promise<void> {
    const { results } = await this.core.db.prepare(`${ApprovalStore.#SELECT} WHERE c.org_id = ? AND c.demo_run = ? AND d.card_id IS NULL AND c.expires_at <= ? LIMIT 200`).bind(scope.org_id, scope.demo_run, iso(now_ms)).all();
    for (const r of results) await this.recordExpiry(this.#row(r, now_ms), now_ms);
  }

  /**
   * The statements that end a card: the decision row (its primary key lets one commit) and the
   * states that follow from it. A card that will not be bought stops counting as spend.
   */
  end(row: CardRow, d: { decision: Exclude<CardStatus, "pending">; request_id: string | null; actor_id: string; actor_role: string; method: ApproverSignature["method"] | null; comment: string | null; signature: ApproverSignature | null; receipt_id: string | null; at: Timestamp }): D1PreparedStatementLike[] {
    const state: RequestState = d.decision === "approved" ? "approved" : "denied";
    const next: Next = d.decision === "approved" ? "system" : "requester";
    const db = this.core.db;
    return [
      db
        .prepare("INSERT INTO approval_decisions (card_id, decision, request_id, actor_id, actor_role, method, comment, approver_signature_json, receipt_id, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(row.card.card_id, d.decision, d.request_id, d.actor_id, d.actor_role, d.method, d.comment, d.signature && JSON.stringify(d.signature), d.receipt_id, d.at),
      this.core.updateRequestState(row.card.request_id, state, row.card.gate.outcome, [...new Set([...row.card.gate.reason_codes, CLOSED_REASON[d.decision]])], next, d.at),
      this.core.updateRequisitionState(row.requisition_id, state),
      ...(d.decision === "approved" ? [] : [db.prepare("UPDATE spend_records SET active = 0 WHERE requisition_id = ?").bind(row.requisition_id)])
    ];
  }

  /** Record an expiry once its time has passed. Safe to call from any read, any number of times. */
  async recordExpiry(row: CardRow, now_ms: number): Promise<void> {
    if (row.status !== "expired" || row.decided) return;
    try {
      await this.core.db.batch(this.end(row, { decision: "expired", request_id: null, actor_id: "svc_authority", actor_role: "system", method: null, comment: null, signature: null, receipt_id: null, at: iso(now_ms) }));
    } catch (error) {
      if (!isUniqueViolation(error)) throw error; // another reader recorded it first
    }
  }
}

export interface ApprovalsDeps {
  store: Store;
  receipts: ReceiptLog;
  keys: Pick<SigningKeys, "signer">;
  ids: IdSource;
  now: () => number;
  passkeys: Passkeys;
  payouts: Payouts;
  /** The rules at the approval stage, and the sanctions list they used (AuthorityService.checkApproval). */
  evaluate: (requisition_id: string, approver: { actor_id: Persona["actor_id"]; role: Role }, payout_confirmed: boolean) => Promise<{ outcome: PolicyOutcome; sanctions?: Screening }>;
}

function refuse(reason_code: ReasonCode, detail: string, request_id: string): ProblemError {
  return new ProblemError("roleNotAllowed", { request_id, reason_code, detail });
}

export class Approvals {
  readonly cards: ApprovalStore;

  constructor(private readonly deps: ApprovalsDeps) {
    this.cards = new ApprovalStore(deps.store);
  }

  private scope(persona: Persona): ReceiptScope {
    return { org_id: persona.org_id, demo_run: persona.demo_run ?? DEFAULT_DEMO_RUN };
  }

  /** The cards this persona may decide, or could have, by status, in their own run. */
  async list(persona: Persona, status: string | null): Promise<{ items: ApprovalCard[] }> {
    const wanted = (status ?? "pending") as CardStatus;
    if (!["pending", "approved", "denied", "expired"].includes(wanted)) throw new ProblemError("invalidRequest", { detail: "status must be pending, approved, denied or expired" });
    const roles = (Object.keys(MAY_DECIDE) as RequiredRole[]).filter((r) => MAY_DECIDE[r].includes(persona.role));
    if (roles.length === 0) return { items: [] };
    const now = this.deps.now();
    await this.cards.recordExpired(this.scope(persona), now);
    const rows = await this.cards.list(this.scope(persona), wanted, roles, (await this.mayDecideOwn(persona)) ? "" : persona.actor_id, now);
    return { items: rows.map((r) => ({ ...r.card, status: r.status })) };
  }

  /** One card, for any persona of its run: the requester may follow it, but not decide it. */
  async get(persona: Persona, card_id: string): Promise<ApprovalCard> {
    const row = await this.find(persona, card_id);
    return { ...row.card, status: row.status };
  }

  private async find(persona: Persona, card_id: string, request_id?: string): Promise<CardRow> {
    const now = this.deps.now();
    const row = ID_PATTERN.test(card_id) ? await this.cards.get(this.scope(persona), card_id, now) : null;
    if (!row) throw new ProblemError("notFound", { detail: "No such approval card.", ...(request_id ? { request_id } : {}) });
    await this.cards.recordExpiry(row, now);
    return row;
  }

  /** Solo mode is the one case where a requester may decide; Cedar checks its conditions. */
  private async mayDecideOwn(persona: Persona): Promise<boolean> {
    return persona.role === "solo_owner" && ((await this.deps.store.orgFlags(persona.org_id))?.solo_mode ?? false);
  }

  async decide(persona: Persona, request_id: string, card_id: string, raw: unknown, method: "inbox" | "slack" = "inbox"): Promise<{ status: 200 | 201; ack: WriteAck }> {
    const parsed = validateApprovalAction(raw);
    if (!parsed.ok) throw new ProblemError("invalidRequest", { detail: parsed.detail, request_id });
    const body = parsed.value;
    const row = await this.find(persona, card_id, request_id);
    if (persona.actor_id === row.card.gate.requester_id && !(await this.mayDecideOwn(persona))) throw refuse("SOD_SELF_APPROVAL", "The person who asked for a purchase can't approve or deny it.", request_id);
    if (!MAY_DECIDE[row.card.gate.required_approver_role].includes(persona.role)) throw refuse("SOD_RECEIVER_CONFLICT", `This card needs the ${row.card.gate.required_approver_role}.`, request_id);

    const hash = await sha256b64uOf(jcs({ action: "approval_decision", card_id, value: body }));
    const seen = await this.replay(persona, request_id, hash);
    if (seen) return seen;
    if (row.status !== "pending") throw new ProblemError("approvalRefused", { request_id, reason_code: CLOSED_REASON[row.status], detail: `This card is already ${row.status}.` });
    if (body.decision_digest !== row.card.gate.decision_digest) throw new ProblemError("approvalRefused", { request_id, reason_code: "PRICE_RISE_RECONFIRM", detail: "The decision changed since this card was shown. Read the card again before deciding." });
    const allowed = body.decision === "approve" ? await this.mayApprove(persona, row, method, body, request_id) : null;
    const passkey = allowed?.passkey;
    const sanctions = allowed?.sanctions;

    const signer = await this.deps.keys.signer("approval");
    if (!signer) throw new ProblemError("misconfigured", { request_id, detail: "This deployment has no approval signing key. Nothing was decided." });
    // Again, now that the rules have run: nothing is approved at or after the expiry time.
    const decided_ms = this.deps.now();
    if (decided_ms >= Date.parse(row.card.expires_at)) throw new ProblemError("approvalRefused", { request_id, reason_code: "APPROVAL_EXPIRED", detail: "This card is already expired." });
    const at = iso(decided_ms);
    const approved = body.decision === "approve";
    // What is signed is recomputed from the card, never read from the request.
    const digest = approved ? await cardDigest(row.card) : await denialDigest(row.card);
    if (approved && digest !== row.approved_action_digest) throw new Error("approval card does not match its recorded digest");
    const signedAs: ApproverSignature["method"] = passkey ? "inbox_passkey" : method;
    const signature = await signApproval(digest, signer, signedAs, at);

    const change = row.card.payout_change;
    const decision = approved ? "approved" : "denied";
    const receipt_id = this.deps.ids.next("rcpt") as ReceiptId;
    const reasons: ReasonCode[] = [CLOSED_REASON[decision]];
    const ack: WriteAck = { request_id, receipt_id, action: "approval_decision", state: decision, requisition_id: row.requisition_id, accepted_at: at, replayed: false };
    const scope: ReceiptScope = { org_id: row.org_id, demo_run: row.demo_run };
    const policy = await this.deps.store.latestDecision(row.requisition_id);
    const draft: ReceiptDraft = {
      receipt_id,
      request_id,
      event: "approval_decided",
      actor: { actor_id: persona.actor_id, role: persona.role },
      subject: { requisition_id: row.requisition_id, award_id: row.card.award_id, card_id, ...(policy ? { decision_id: policy.decision_id } : {}) },
      amount: row.card.signed_fields.amount,
      outcome: approved ? row.card.gate.outcome : "BLOCK",
      reason_codes: reasons,
      checks: [
        { check: "approval.separation_of_duties", result: "pass" },
        { check: "approval.decision_digest", result: "pass" },
        ...(approved && change ? [{ check: "payout.change_confirmed", result: "pass" as const }] : []),
        ...(passkey ? [{ check: "approval.step_up", result: "pass" as const, reason_code: "STEP_UP_PASSKEY_REQUIRED" as const }] : []),
        { check: "approval.granted", result: approved ? "pass" : "fail", reason_code: reasons[0]! },
        ...(sanctions ? [sanctionsCheck(sanctions.result)] : [])
      ],
      ...(change ? { payout_details_digest: await changeDigest(row.card) } : {}),
      approved_action_digest: digest,
      approver_signature: signature,
      ...(sanctions ? { sanctions_list: sanctions.list } : {}),
      versions: policy!.versions,
      recorded_at: at,
      synthetic: true
    };
    try {
      await this.deps.store.db.batch([
        this.deps.store.insertRequest({ request_id, action: "approval_decision", org_id: row.org_id, body_hash: hash, actor_id: persona.actor_id, requisition_id: row.requisition_id, receipt_id, state: decision, outcome: draft.outcome!, reason_codes: reasons, next: approved ? "system" : "requester", ack, created_at: at }),
        ...this.cards.end(row, { decision, request_id, actor_id: persona.actor_id, actor_role: persona.role, method: signedAs, comment: body.comment ?? null, signature: approved ? signature : null, receipt_id, at }),
        ...(passkey ? passkey.statements(request_id, at) : []),
        ...(approved && change ? [this.deps.payouts.confirm({ card_id, requisition_id: row.requisition_id, scope, merchant_id: row.card.signed_fields.payee.merchant_id, account_ref: change.now, is_test: change.test, actor_id: persona.actor_id, receipt_id, at })] : []),
        this.deps.receipts.stage(scope, draft)
      ]);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // The same request twice, or someone else decided first. Either way nothing here was written.
      const raced = await this.replay(persona, request_id, hash);
      if (raced) return raced;
      const now = await this.cards.get(scope, card_id, this.deps.now());
      const status = now && now.status !== "pending" ? now.status : "denied";
      throw new ProblemError("approvalRefused", { request_id, reason_code: CLOSED_REASON[status], detail: `This card is already ${status}.` });
    }
    await this.deps.receipts.flush(scope);
    return { status: 201, ack };
  }

  /**
   * The rules again, now with an approver. Passes only if they still ask for no more than they did when
   * the supplier was chosen. The card's own level can be higher, when an outside check raised it; that
   * must not hide a change in the rules. Nor must a review for one reason, such as the price, hide a
   * new one, such as a name close to the sanctions list. Last, the passkey, if the card asked for one.
   */
  private async mayApprove(persona: Persona, row: CardRow, method: "inbox" | "slack", { step_up, payout_change_confirmed }: Pick<ApprovalAction, "step_up" | "payout_change_confirmed">, request_id: string): Promise<{ passkey: PasskeyUse | null; sanctions?: Screening }> {
    const change = row.card.payout_change;
    if (change && !payout_change_confirmed) throw new ProblemError("approvalRefused", { request_id, reason_code: "PAYEE_CHANGE_HOLD", detail: "The supplier's payout details changed. Check the change with the supplier another way, such as a phone number you already had, and confirm that you did. Nothing was approved. It can still be denied." });
    if (!change && payout_change_confirmed) throw new ProblemError("invalidRequest", { request_id, detail: "This card has no payout change to confirm." });
    const { outcome: now, sanctions } = await this.deps.evaluate(row.requisition_id, { actor_id: persona.actor_id, role: persona.role }, change !== undefined);
    const sod = now.reason_codes.find((c) => c === "SOD_SELF_APPROVAL" || c === "SOD_RECEIVER_CONFLICT");
    if (sod) throw refuse(sod, "Separation of duties: this persona can't approve this purchase.", request_id);
    const award = await this.deps.store.latestDecision(row.requisition_id);
    const then = award?.rules_outcome ?? row.card.gate.outcome;
    const added = now.reason_codes.find((c) => REVIEW_CODES.has(c) && !award?.reason_codes.includes(c));
    if (sanctions?.result === "grey_band") await this.deps.receipts.flush({ org_id: row.org_id, demo_run: row.demo_run });
    const unseen = !added && sanctions !== undefined && (await unseenEntries(this.deps.store.db, sanctions, { award_of: row.card.request_id }));
    const found = unseen ? "OFAC_GREY_BAND" : added;
    if (now.outcome === "BLOCK" || RANK[now.outcome] > RANK[then] || found) {
      throw new ProblemError("approvalRefused", { request_id, reason_code: found ?? now.reason_codes[0] ?? "OUTCOME_UNKNOWN", detail: unseen ? "The supplier's name is now close to another entry on the sanctions list than this card shows. Nothing was approved. Deny it and ask for the purchase again to see that entry." : found === "OFAC_LIST_UNAVAILABLE" ? "This supplier's name can't be checked against an up-to-date sanctions list right now. Nothing was approved. Try again later." : "The spending rules no longer allow this approval. Nothing was approved." });
    }
    if (!row.card.gate.step_up_required) {
      if (now.step_up_required) throw new ProblemError("stepUpRequired", { request_id, detail: "The spending rules now ask for the owner's passkey, which this card was not made for. Nothing was approved. It can still be denied." });
      return { passkey: null, ...(sanctions ? { sanctions } : {}) };
    }
    if (method !== "inbox") throw new ProblemError("stepUpRequired", { request_id, detail: "This approval needs the owner's passkey, so it can only be given on the site." });
    if (persona.role !== "owner" || now.reason_codes.includes("SOLO_COOLING_OFF")) throw new ProblemError("stepUpRequired", { request_id, detail: "Approving your own purchase needs a waiting time that this sandbox does not offer. It can still be denied." });
    // A change this card does not show can't be confirmed with it, passkey or not.
    if (now.reason_codes.includes("PAYEE_CHANGE_HOLD")) throw new ProblemError("approvalRefused", { request_id, reason_code: "PAYEE_CHANGE_HOLD", detail: "The supplier's payout details changed, and nobody has confirmed the change. Nothing was approved. It can still be denied." });
    const passkey = await this.deps.passkeys.verify(persona, row.card.card_id, await stepUpDigest(row.card), step_up, request_id);
    return { passkey, ...(sanctions ? { sanctions } : {}) };
  }

  /** A question for the owner's device about this card, while the card is open. It approves nothing. */
  async stepUpChallenge(persona: Persona, card_id: string): Promise<StepUpChallenge> {
    const row = await this.find(persona, card_id);
    if (persona.role !== "owner" || persona.actor_id === row.card.gate.requester_id) throw new ProblemError("roleNotAllowed", { detail: "Only the owner can approve this purchase, and never their own." });
    if (row.status !== "pending") throw new ProblemError("approvalRefused", { reason_code: CLOSED_REASON[row.status], detail: `This card is already ${row.status}.` });
    if (!row.card.gate.step_up_required) throw new ProblemError("invalidRequest", { detail: "This card needs no passkey." });
    return this.deps.passkeys.challenge(persona, card_id, await stepUpDigest(row.card));
  }

  private async replay(persona: Persona, request_id: string, hash: string): Promise<{ status: 200; ack: WriteAck } | null> {
    const existing = await this.deps.store.getRequest(request_id);
    if (!existing) return null;
    if (existing.action !== "approval_decision" || existing.body_hash !== hash || existing.actor_id !== persona.actor_id || existing.org_id !== persona.org_id) {
      throw new ProblemError("idempotencyKeyReused", { request_id, detail: "Use a new request ID for a different request; to learn what happened to this one, read its status." });
    }
    return { status: 200, ack: { ...existing.ack, replayed: true } };
  }
}
