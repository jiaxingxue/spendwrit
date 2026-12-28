/**
 * Goods received (design 2.3 step 11; contracts openapi/authority.yaml confirmGoodsReceived): after a
 * purchase is paid, the receiver confirms once that the goods arrived.
 *
 *   - Never the person who asked for the purchase or approved it, whatever role their session has.
 *     A purchase within the requester's limit has no approver, so there only the requester is ruled out.
 *   - Only the receiver role, and only for a purchase of the caller's own demo run.
 *   - Only a paid purchase, and only once: the table's primary key decides a race.
 *   - It moves no money and changes nothing about the purchase: the stored state stays "paid" and the
 *     status shows "goods_received". The kill switch does not stop it, since nothing is bought.
 */
import type { Award, ReceiptId, RequestId, WriteAck } from "@spendwrit/contracts";
import type { ReceiptDraft } from "@spendwrit/receipts";
import { isUniqueViolation } from "./d1.js";
import { ProblemError } from "./http.js";
import { ID_PATTERN, type IdSource } from "./ids.js";
import type { ReceiptLog, ReceiptScope } from "./receipts.js";
import type { Persona } from "./session.js";
import { DEFAULT_DEMO_RUN, type GoodsReceiptRow, type Store } from "./store.js";
import { validateGoodsReceived } from "./validate.js";

export interface GoodsDeps {
  store: Store;
  receipts: ReceiptLog;
  ids: IdSource;
  now: () => number;
}

export class GoodsReceipts {
  constructor(private readonly deps: GoodsDeps) {}

  async confirm(persona: Persona, request_id: RequestId, requisition_id: string, raw: unknown): Promise<{ status: 200 | 201; ack: WriteAck }> {
    const { store, receipts } = this.deps;
    const parsed = validateGoodsReceived(raw);
    if (!parsed.ok) throw new ProblemError("invalidRequest", { detail: parsed.detail, request_id });
    const scope: ReceiptScope = { org_id: persona.org_id, demo_run: persona.demo_run ?? DEFAULT_DEMO_RUN };
    const found = ID_PATTERN.test(requisition_id) ? await store.getRequisition(requisition_id) : null;
    if (!found || found.requisition.org_id !== scope.org_id || (await store.demoRunOf(requisition_id)) !== scope.demo_run) {
      throw new ProblemError("notFound", { request_id, detail: "No such purchase." });
    }
    const refuse = (detail: string) => new ProblemError("roleNotAllowed", { request_id, reason_code: "SOD_RECEIVER_CONFLICT", detail });
    if (persona.actor_id === found.requisition.requester.actor_id) throw refuse("The person who asked for a purchase can't confirm that its goods arrived.");
    if ((await store.approversOf(requisition_id)).includes(persona.actor_id)) throw refuse("The person who approved a purchase can't confirm that its goods arrived.");
    if (persona.role !== "receiver") throw refuse("Only the receiver can confirm that the goods arrived.");

    const seen = await this.replay(persona, request_id, requisition_id);
    if (seen) return seen;
    const already = () => new ProblemError("goodsAlreadyReceived", { request_id, detail: "The goods of this purchase were already confirmed as received. Nothing was recorded again." });
    if (await store.goodsReceipt({ requisition_id })) throw already();
    if (found.state !== "paid") throw new ProblemError("notPaid", { request_id, detail: "This purchase is not paid, so there are no goods to confirm. Nothing was recorded." });

    const award = (await store.getAward(requisition_id)) as Award | null;
    const decision = await store.latestDecision(requisition_id);
    if (!award || !decision) throw new Error("a paid purchase has no award or decision");
    const at = new Date(this.deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const receipt_id = this.deps.ids.next("rcpt") as ReceiptId;
    const ack: WriteAck = { request_id, receipt_id, action: "confirm_goods_received", state: "goods_received", requisition_id, accepted_at: at, replayed: false };
    const draft: ReceiptDraft = {
      receipt_id,
      request_id,
      event: "goods_received",
      actor: { actor_id: persona.actor_id, role: persona.role },
      subject: { requisition_id, award_id: award.award_id },
      amount: { amount_minor: award.total.amount_minor, currency: award.total.currency },
      checks: [
        { check: "goods.order_paid", result: "pass" },
        { check: "goods.separation_of_duties", result: "pass" },
        { check: "goods.first_confirmation", result: "pass" }
      ],
      versions: decision.versions,
      recorded_at: at,
      synthetic: true
    };
    try {
      await store.db.batch([store.insertGoodsReceipt({ requisition_id, request_id, receipt_id, org_id: scope.org_id, actor_id: persona.actor_id, ack, received_at: at }), receipts.stage(scope, draft)]);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Someone was faster: this same request, or another confirmation of the same purchase.
      const same = await this.replay(persona, request_id, requisition_id);
      if (same) return same;
      throw already();
    }
    await receipts.flush(scope);
    return { status: 201, ack };
  }

  /** Whether a confirmation was recorded under this request ID, which then no other write may use. */
  async used(request_id: string): Promise<boolean> {
    return (await this.deps.store.goodsReceipt({ request_id })) !== null;
  }

  /** The first answer to this request ID again, or a refusal if the ID was used for anything else. */
  private async replay(persona: Persona, request_id: string, requisition_id: string): Promise<{ status: 200; ack: WriteAck } | null> {
    const row: GoodsReceiptRow | null = await this.deps.store.goodsReceipt({ request_id });
    if (row && row.requisition_id === requisition_id && row.actor_id === persona.actor_id) return { status: 200, ack: { ...row.ack, replayed: true } };
    if (row || (await this.deps.store.getRequest(request_id))) {
      throw new ProblemError("idempotencyKeyReused", { request_id, detail: "Use a new request ID for a different request; to learn what happened to this one, read its status." });
    }
    return null;
  }
}
