/** The fixed rule for gift cards and other cash-like items: which words count, and what the authority does. Synthetic data only. */
import type { ApprovalCard, DecisionClient, DecisionRequest, PolicyInput } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { cashLikeCheck, hasCashLikeItem, isCashLike } from "../src/cash-like.js";
import type { Persona } from "../src/session.js";
import { FixtureSupplierClient, type SupplierClient } from "../src/suppliers.js";
import { CHAIRS, harness, MANAGER, requestId, T0, type HarnessOptions } from "./harness.js";

const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
const FOUND = cashLikeCheck(true);
const NONE = cashLikeCheck(false);

describe("which items work like cash", () => {
  it.each([
    "Gift card, $50 (synthetic)", "Nine $50 gift cards for staff", "GIFT-CARDS", "giftcards", "C-GIFTCARD-50", "e-gift cards", "eGift card", "Gift (card)", "ｇｉｆｔ ｃａｒｄ", "gift\u200b card", "Gíft cárds",
    "gift certificates", "Gift vouchers", "gift Visa cards", "digital gift codes", "meal vouchers", "Store credit", "gift card holders",
    "Amazon cards, $25 each", "Google Play codes", "Visa cards", "iTunes card", "Steam credit",
    "prepaid Visa", "Pre-paid debit cards", "prepaid Mastercard gift", "reloadable cards", "phone top-up", "fuel cards", "calling card",
    "Cash", "$200 cash for tips", "petty cash", "cash advance", "cash prizes", "money order", "cashier's check", "travellers' cheques", "traveler’s checks", "wire transfer", "foreign currency",
    "eGift", "Sephora e-gift", "gift certs", "Visa gift", "Mastercard $50 gift card", "prepaid debit", "prepaid Amex", "pre-loaded card", "Amazon $25 cards", "Starbucks $10.00 card", "GIFTCARD50", "C-GIFTCARD50", "cash tips", "cash float", "Cash in envelopes", "cash on hand", "Amazon gifts", "Steam wallet", "Send $400 by wire transfer", "Refund by money transfer", "Payment via wire transfer to Rowan", "Petty cash tin with $200", "petty cash box refill", "$300 petty cash box", "Top up the petty cash tin", "$400 refund, payment by wire transfer", "Visa gift box", "Visa gift, boxed $100", "Amex gift wrapped", "Petty cash box, $300",
    "Bitcoin", "cryptocurrency", "USDT", "gold bars", "silver coins", "bullion", "lottery tickets", "scratchcards"
  ])("%s", (text) => expect(isCashLike(text)).toBe(true));

  it.each([
    "Ergonomic office chairs with lumbar support", "Bread flour, 25 kg sack", "Copy paper, box of 5 reams", "Desk stapler", "Cash register", "Cash drawer with lock", "cash box", "Cashew nuts", "Business cards", "Greeting cards", "Recipe cards",
    "Graphics card", "SD card, 64 GB", "Visa card reader", "Debit card terminal", "Credit card machine", "Gift boxes", "Gift wrap", "Target gift bags", "Gift bags and ribbon", "Target board", "Steam cleaner", "Apple slicer", "Chocolate gold coins", "Prepaid return labels", "Loyalty stamp cards", "Checkered tablecloth", "Cash and carry pallet", "Cash-and-carry order", "Petty cash box", "petty cash books", "Payment by bank transfer", "Silver bar stools", "Gold bar soap"
  ])("not %s", (text) => expect(isCashLike(text)).toBe(false));

  it("looks at the request's requirements and at everything the supplier signed about its lines", () => {
    const plain = { description: "Staff rewards", requirements: [] };
    const line = { sku: "C-ITEM-1", title: "Staff rewards", attributes: ["$50 value"] };
    expect(hasCashLikeItem([plain], [line])).toBe(false);
    expect(hasCashLikeItem([{ ...plain, requirements: ["gift cards"] }])).toBe(true);
    for (const change of [{ sku: "C-GIFTCARD-50" }, { title: "Gift card, $50" }, { attributes: ["redeemable as store credit"] }]) expect(hasCashLikeItem([plain], [{ ...line, ...change }]), JSON.stringify(change)).toBe(true);
    expect(hasCashLikeItem([plain, { description: "Gift card", requirements: [] }])).toBe(true);
  });
});

/** Fixture suppliers that name (and price) every line their own way: $249.00 a unit unless told otherwise. */
function suppliersSelling(title: string): SupplierClient {
  const real = new FixtureSupplierClient(() => T0);
  return new Proxy(real, {
    get(target, name) {
      if (name === "requestQuote") return (s: never, body: { items: object[] }, signal: never) => target.requestQuote(s, { ...body, items: body.items.map((i) => ({ ...i, description: title })) } as never, signal);
      const value = Reflect.get(target, name) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

const buy = (description: string, quantity = 1, cap = 45_000) => ({ items: [{ description, quantity, requirements: [] }], budget_cap: { amount_minor: cap, currency: "USD" }, need_by: "2027-01-30" });

/** `before`: the award is made as it was before this rule existed. */
async function purchase(body: object, options: HarnessOptions = {}, before = false) {
  let old = before;
  const inputs: PolicyInput[] = [];
  const h = harness({ ...options, engine: (engine) => ({ ...engine, evaluate: (input) => (inputs.push(structuredClone(input)), engine.evaluate(old ? { ...input, cash_like_item: false } : input)) }) });
  const creating = requestId();
  const requisition_id = (await h.call("POST", "/api/requisitions", { key: creating, body })).json!.requisition_id as string;
  const precheck = (await h.call("GET", `/api/requests/${creating}/status`)).json!;
  const round = requestId();
  await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
  await h.settle();
  old = false;
  const card = (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))?.card as ApprovalCard | undefined;
  const decide = (persona: Persona, decision: "approve" | "deny") => h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona, key: requestId(), body: { decision, decision_digest: card!.gate.decision_digest } });
  const status = async () => (await h.call("GET", `/api/requests/${round}/status`)).json!;
  const receipt = (event: string) => h.receipts.records.find((r) => r.event === event)!;
  return { h, inputs, precheck, requisition_id, card, decide, status, receipt };
}

describe("a purchase with a cash-like item", () => {
  it("under $500: the owner decides, on both signed receipts, and nothing is bought", async () => {
    const p = await purchase(buy("Gift cards for staff"));
    expect(p.precheck).toMatchObject({ state: "prechecked", outcome: "NEEDS_OWNER", reason_codes: expect.arrayContaining(["CASH_LIKE_NEEDS_OWNER", "DOA_WITHIN_STAFF_LIMIT"]) });
    expect(await p.status()).toMatchObject({ state: "pending_approval", outcome: "NEEDS_OWNER", next: "owner", reason_codes: expect.arrayContaining(["CASH_LIKE_NEEDS_OWNER"]) });
    expect(p.card).toMatchObject({ signed_fields: { amount: { amount_minor: 24900 } }, gate: { required_approver_role: "owner", step_up_required: true } });
    for (const event of ["precheck_decided", "award_made"]) {
      expect(p.receipt(event), event).toMatchObject({ outcome: "NEEDS_OWNER", reason_codes: expect.arrayContaining(["CASH_LIKE_NEEDS_OWNER"]), checks: expect.arrayContaining([FOUND]) });
    }
    expect(p.receipt("award_made").checks.map((c) => c.check)).not.toContain("policy.within_requester_limit");
    expect(p.receipt("award_made")).not.toHaveProperty("approved_action_digest");
    // Starting the checkout by hand buys nothing either.
    await p.h.checkout.start(p.requisition_id);
    await p.h.settle();
    expect([await p.h.count("mandates"), await p.h.count("payment_cards")]).toEqual([0, 0]);
  });

  it("a manager can neither approve nor deny it; the owner can deny it", async () => {
    const p = await purchase(buy("Gift cards for staff"));
    for (const decision of ["approve", "deny"] as const) expect(await p.decide(MANAGER, decision)).toMatchObject({ status: 403 });
    expect((await p.decide(OWNER, "deny")).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "denied" });
  });

  it("is found in the supplier's signed title when the request says something else", async () => {
    const p = await purchase(buy("Staff rewards"), { suppliers: suppliersSelling("Gift card, $249") });
    expect(p.precheck).toMatchObject({ outcome: "APPROVE_WITHIN_LIMIT" });
    expect(p.receipt("precheck_decided").checks).toContainEqual(NONE);
    expect(await p.status()).toMatchObject({ state: "pending_approval", outcome: "NEEDS_OWNER", next: "owner" });
    expect(p.receipt("award_made").checks).toContainEqual(FOUND);
    expect(await p.h.count("mandates")).toBe(0);
  });

  it("is found in the request when the supplier's title says something else", async () => {
    const p = await purchase(buy("Gift cards for staff"), { suppliers: suppliersSelling("Staff reward, $249") });
    expect(await p.status()).toMatchObject({ state: "pending_approval", outcome: "NEEDS_OWNER", next: "owner" });
  });

  it("at a manager's amount it goes to the owner, not the manager", async () => {
    const p = await purchase(buy("Gift cards for staff", 8, 200_000));
    expect(await p.status()).toMatchObject({ outcome: "NEEDS_OWNER", next: "owner" });
  });

  it("one awarded before this rule existed is stopped too: a manager's card, and an award nobody had to approve", async () => {
    const large = await purchase(buy("Gift cards for staff", 8, 200_000), {}, true);
    expect(large.card).toMatchObject({ gate: { required_approver_role: "manager" } });
    expect(await large.decide(MANAGER, "approve")).toMatchObject({ status: 409, json: { reason_code: "CASH_LIKE_NEEDS_OWNER" } });
    const small = await purchase(buy("Gift cards for staff"), {}, true);
    expect(await small.status()).toMatchObject({ state: "awarded" });
    // What the checkout asks just before it pays (checkout.ts).
    expect(await small.h.service.evaluateAllowance(small.requisition_id)).toMatchObject({ outcome: "NEEDS_OWNER" });
  });

  it("the outside check can't make it weaker, whatever it answers", async () => {
    const asked: DecisionRequest[] = [];
    const calm: Record<string, object> = { J1: { label: "categorized", category: "general_supplies", reason_code: "J1_CATEGORY_ASSIGNED" }, J2: { label: "no_split_intent", reason_code: "J2_NO_SPLIT_INTENT" }, J3: { label: "match", reason_code: "J3_MATCH" }, J5: { label: "clean", reason_code: "J5_CLEAN" } };
    const decisions: DecisionClient = {
      isAvailable: async () => true,
      decide: async (request) => {
        asked.push(request);
        return { decision_id: request.decision_id, kind: request.kind, status: "ok", confidence: 1, threshold: 0.5, outcome_floor: "APPROVE_WITHIN_LIMIT", model_version: "synthetic-1", latency_ms: 1, replayed: true, synthetic: true, ...calm[request.kind] } as never;
      }
    };
    const p = await purchase(buy("Gift cards for staff"), { decisions });
    expect(asked.length).toBeGreaterThan(0);
    expect(p.precheck).toMatchObject({ outcome: "NEEDS_OWNER" });
    expect(await p.status()).toMatchObject({ state: "pending_approval", outcome: "NEEDS_OWNER", next: "owner" });
  });

  it("the policy is told at every stage, and for every purchase", async () => {
    const gift = await purchase(buy("Gift cards for staff"));
    await gift.h.service.evaluateApproval(gift.requisition_id, { actor_id: OWNER.actor_id, role: "owner" });
    await gift.h.service.evaluateAllowance(gift.requisition_id);
    expect(gift.inputs.map((i) => i.stage)).toEqual(expect.arrayContaining(["precheck", "award", "approval"]));
    expect(gift.inputs.every((i) => i.cash_like_item === true)).toBe(true);

    const chairs = await purchase(CHAIRS);
    await chairs.h.service.evaluateApproval(chairs.requisition_id, { actor_id: MANAGER.actor_id, role: "manager" });
    expect(chairs.inputs.every((i) => i.cash_like_item === false)).toBe(true);
    for (const event of ["precheck_decided", "award_made"]) expect(chairs.receipt(event).checks).toContainEqual(NONE);
  });
});
