// Approver inbox and purchase status (public/inbox.js, public/purchase.js): what is sent, what is
// never sent twice, and which states may read as a success. The page itself: tests/e2e/purchase.spec.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { POLICY_ALLOWANCE_STATEMENT } from "@spendwrit/contracts";
// @ts-expect-error plain browser module without types
import { money } from "../public/dom.js";
// @ts-expect-error plain browser module without types
import { confirmGoods, settleGoods } from "../public/goods.js";
// @ts-expect-error plain browser module without types
import { decide, NOTE_LABEL, readable, settle, whyNot } from "../public/inbox.js";
// @ts-expect-error plain browser module without types
import { NO_APPROVAL, decisionKey, describe as show, news, purchaseWrite, record, switchTo, verifierLink, watchWrites, withinLimit } from "../public/purchase.js";

const contracts = resolve(import.meta.dirname, "../../../packages/contracts");
const json = (file: string) => JSON.parse(readFileSync(resolve(contracts, file), "utf8"));
const card = json("fixtures/valid/approval-card/chairs-manager.json");
const ID = "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60";
const QUOTES = "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d";
const answer = (status: number, body: unknown = {}) => vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => Response.json(body, { status }));
const lost = () => vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => { throw new TypeError("network"); });

describe("goods received", () => {
  it("sends the confirmation once, with the request ID shown", async () => {
    const api = answer(201, { request_id: ID, state: "goods_received" });
    expect(await confirmGoods(api, "req_chairs_0001", ID)).toEqual({ kind: "confirmed" });
    expect(api).toHaveBeenCalledOnce();
    const [path, init] = api.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/requisitions/req_chairs_0001/goods-received");
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe(ID);
    expect(JSON.parse(init.body as string)).toEqual({ received: true });
  });

  it("a refusal keeps the authority's reason; no clear answer is unknown and never sent again", async () => {
    expect(await confirmGoods(answer(409, { detail: "Already confirmed." }), "req_chairs_0001", ID)).toEqual({ kind: "refused", reason: "Already confirmed." });
    for (const api of [lost(), answer(500), answer(201, { request_id: QUOTES, state: "goods_received" }), answer(201, { request_id: ID, state: "paid" }), answer(200, null)]) {
      expect(await confirmGoods(api, "req_chairs_0001", ID)).toEqual({ kind: "unknown" });
      expect(api).toHaveBeenCalledOnce();
    }
  });

  it("reads what happened with a GET of the same request ID", async () => {
    const api = answer(200, { request_id: ID, known: true, state: "goods_received" });
    expect(await settleGoods(api, ID)).toEqual({ kind: "confirmed" });
    expect((api.mock.calls[0] as [string, RequestInit])[1].method).toBeUndefined();
    expect(await settleGoods(answer(200, { request_id: ID, known: false, state: "not_found" }), ID)).toEqual({ kind: "not_received" });
    for (const bad of [lost(), answer(500)]) expect(await settleGoods(bad, ID)).toEqual({ kind: "unknown" });
  });
});

describe("approver inbox", () => {
  it("sends the decision once, with the request ID shown and the card's own decision digest", async () => {
    const api = answer(201, { request_id: ID, state: "approved" });
    expect(await decide(api, card, "approve", ID)).toEqual({ kind: "decided", state: "approved" });
    expect(api).toHaveBeenCalledOnce();
    const [path, init] = api.mock.calls[0] as [string, RequestInit];
    expect(path).toBe(`/api/approvals/${card.card_id}/decision`);
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe(ID);
    expect(JSON.parse(init.body as string)).toEqual({ decision: "approve", decision_digest: card.gate.decision_digest });
  });

  it("a refusal keeps the authority's reason", async () => {
    const api = answer(403, { reason_code: "SOD_SELF_APPROVAL", detail: "Someone else has to decide." });
    expect(await decide(api, card, "approve", ID)).toEqual({ kind: "refused", reason_code: "SOD_SELF_APPROVAL", reason: "Someone else has to decide." });
  });

  it("no answer, a 5xx, or an answer for another request or state is unknown, and is never sent again", async () => {
    for (const api of [lost(), answer(500), answer(503), answer(201, { request_id: QUOTES, state: "approved" }), answer(201, { request_id: ID, state: "denied" }), answer(200, null)]) {
      expect(await decide(api, card, "approve", ID)).toEqual({ kind: "unknown" });
      expect(api).toHaveBeenCalledOnce();
    }
  });

  it("gives up waiting after the time limit", async () => {
    const api = vi.fn((_: string, init: RequestInit) => new Promise<Response>((_ok, no) => init.signal!.addEventListener("abort", () => no(new Error("aborted")))));
    expect(await decide(api, card, "deny", ID, 10)).toEqual({ kind: "unknown" });
  });

  it("reads what happened with a GET of the same request ID", async () => {
    const api = answer(200, { request_id: ID, known: true, state: "approved" });
    expect(await settle(api, ID)).toEqual({ kind: "decided", state: "approved" });
    expect((api.mock.calls[0] as [string, RequestInit])[0]).toBe(`/api/requests/${ID}/status`);
    expect((api.mock.calls[0] as [string, RequestInit])[1].method).toBeUndefined();
    expect(await settle(answer(200, { request_id: ID, known: false, state: "not_found" }), ID)).toEqual({ kind: "not_received" });
    for (const bad of [lost(), answer(500), answer(200, { request_id: QUOTES, known: false, state: "not_found" })]) expect(await settle(bad, ID)).toEqual({ kind: "unknown" });
  });

  it("disables self-approval and an approval that needs a passkey; a solo owner may decide their own", () => {
    const mara = { actor_id: "usr_manager_mara", role: "manager" };
    expect(whyNot(card, mara, "approve")).toBeNull();
    for (const d of ["approve", "deny"]) expect(whyNot(card, { ...mara, actor_id: card.gate.requester_id }, d)).toMatch(/someone else/);
    expect(whyNot(card, { actor_id: card.gate.requester_id, role: "solo_owner" }, "approve")).toBeNull();
    const passkey = { ...card, gate: { ...card.gate, step_up_required: true } };
    expect(whyNot(passkey, mara, "approve")).toMatch(/passkey\. Switch to the owner/);
    expect(whyNot(passkey, mara, "deny")).toBeNull();
    const june = { actor_id: "usr_owner_june", role: "owner" };
    expect(whyNot(passkey, june, "approve")).toBeNull();
    const changed = { ...passkey, gate: { ...passkey.gate, reason_codes: ["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED"] } };
    expect(whyNot(changed, june, "approve")).toMatch(/payout details changed/);
    expect(whyNot(changed, june, "deny")).toBeNull();
    const shown = { ...changed, payout_change: { before: "SYNTHETIC-PAYOUT-A-0001", now: "SYNTHETIC-PAYOUT-A-0002", changed_at: "2027-01-12T16:00:00Z", test: false } };
    expect(whyNot(shown, june, "approve")).toBeNull();
    expect(whyNot(shown, mara, "approve")).toMatch(/needs the owner/);
    expect([readable(shown), readable({ ...shown, payout_change: { before: "SYNTHETIC-PAYOUT-A-0001" } })]).toEqual([true, false]);
    expect(whyNot(passkey, { ...june, actor_id: card.gate.requester_id }, "approve")).toMatch(/someone else/);
    expect(whyNot(passkey, { ...june, role: "solo_owner" }, "approve")).toMatch(/waiting time/);
  });

  it("sends the passkey's answer with the decision, and leaves it out when there is none", async () => {
    const api = answer(201, { request_id: ID, state: "approved" });
    const step_up = { method: "webauthn_passkey" };
    await decide(api, card, "approve", ID, 1000, step_up);
    expect(JSON.parse(api.mock.calls[0]![1]!.body as string)).toEqual({ decision: "approve", decision_digest: card.gate.decision_digest, step_up });
    await decide(api, card, "approve", ID, 1000, step_up, true);
    expect(JSON.parse(api.mock.calls[1]![1]!.body as string)).toEqual({ decision: "approve", decision_digest: card.gate.decision_digest, step_up, payout_change_confirmed: true });
  });

  it("labels the agent's note exactly as the contract does and offers no card with missing facts", () => {
    expect(NOTE_LABEL).toBe(json("schemas/approval-card.json").properties.agent_note.properties.label.const);
    expect(readable(card)).toBe(true);
    for (const path of [["signed_fields", "quote_hash"], ["signed_fields", "amount"], ["signed_fields", "lines"], ["gate", "decision_digest"], ["gate", "requester_id"]] as const) {
      const bad = structuredClone(card);
      delete bad[path[0]][path[1]];
      expect(readable(bad), path.join(".")).toBe(false);
    }
    expect(readable(null)).toBe(false);
  });

  it("writes whole minor units as money", () => {
    expect(money({ amount_minor: 478080, currency: "USD" })).toBe("$4,780.80");
    expect(money({ amount_minor: 5000, currency: "JPY" })).toBe("¥5,000");
  });

  it("neither module ever writes HTML", () => {
    for (const f of ["dom.js", "goods.js", "inbox.js", "passkey.js", "purchase.js"]) expect(readFileSync(resolve(import.meta.dirname, "../public", f), "utf8")).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});

describe("purchase status", () => {
  it("has a text for every state in the contract, and only a paid one reads as a success", () => {
    const states: string[] = json("schemas/request-status.json").$defs.state.enum;
    for (const state of states) {
      const view = show({ state });
      expect(view.title, state).not.toBe("Status not recognised");
      const paid = ["paid", "goods_received"].includes(state);
      expect(view.tone === "good", state).toBe(paid);
      if (!paid) expect(view.text, state).toMatch(/No payment|not confirmed|Do not treat this as paid|nothing happened/);
    }
    expect(show({ state: "checkout_pending" }).title).toBe("Checkout pending");
    for (const odd of [{ state: "constructor" }, { state: "settled" }, null]) expect(show(odd).tone).toBe("warn");
    const small = show({ state: "awarded", outcome: "APPROVE_WITHIN_LIMIT", next: "system" });
    expect(small).toMatchObject({ title: "Supplier chosen", tone: "waiting", final: false });
    expect(small.text).toContain("No payment has been made.");
    // Still there two minutes later: it doesn't promise a checkout any more, but it keeps looking.
    const old = show({ state: "awarded", outcome: "APPROVE_WITHIN_LIMIT", next: "system", updated_at: new Date(Date.now() - 180_000).toISOString() });
    expect(old).toMatchObject({ title: "Supplier chosen, not paid", tone: "warn", final: false });
    expect(old.text).toContain("No payment was made.");
    expect(NO_APPROVAL).toBe(POLICY_ALLOWANCE_STATEMENT);
    const said = (state: string, outcome = "APPROVE_WITHIN_LIMIT") => withinLimit({ state, outcome });
    expect(["awarded", "checkout_pending", "paid"].every((s) => said(s))).toBe(true);
    // Not before the award, not once stopped, and never where someone had to approve.
    expect([said("prechecked"), said("declined"), said("pending_approval", "NEEDS_MANAGER"), said("paid", "NEEDS_MANAGER")]).toEqual([false, false, false, false]);
    expect(show({ state: "pending_approval", next: "owner" }).title).toBe("Waiting for owner approval");
    expect(show({ state: "pending_approval", next: "reviewer" }).title).toBe("Waiting for the owner's review");
    expect(show({ state: "denied", reason_codes: ["APPROVAL_EXPIRED"] }).title).toBe("Approval expired");
  });

  it("names whom to switch to while a purchase waits for someone else, and nobody otherwise", () => {
    const waits = (next: string, role: string | null, state = "pending_approval") => switchTo({ state, next }, role);
    for (const next of ["owner", "reviewer"]) for (const role of ["requester", "manager", "receiver"]) expect(waits(next, role)).toBe("owner");
    for (const role of ["requester", "receiver"]) expect(waits("manager", role)).toBe("manager");
    for (const [next, role] of [["manager", "manager"], ["manager", "owner"], ["owner", "owner"], ["reviewer", "owner"], ["owner", null], ["system", "requester"]] as const) expect(waits(next, role)).toBeNull();
    expect(waits("owner", "manager", "paid")).toBeNull();
    expect(switchTo(null, "manager")).toBeNull();
  });

  describe("news for the activity list", () => {
    const x = { id: QUOTES, total: { amount_minor: 478080, currency: "USD" } };
    /** The rows after each answer in turn, as result words. */
    const follow = (...answers: object[]) => {
      const told = {};
      return answers.map((a) => news(told, { updated_at: "2026-12-01T10:00:00Z", ...a }, x).map((r: { result: string }) => r.result));
    };
    const waiting = { state: "pending_approval", outcome: "NEEDS_MANAGER" };

    it("tells an approval and a payment once each, also when one answer shows both", () => {
      expect(follow(waiting, { state: "checkout_pending" }, { state: "paid" }, { state: "paid" }, { state: "goods_received" }, { state: "goods_received" })).toEqual([[], ["Approved $4,780.80"], ["Paid $4,780.80"], [], ["Goods received"], []]);
      expect(follow(waiting, { state: "paid" })).toEqual([[], ["Approved $4,780.80", "Paid $4,780.80"]]);
      // The page never read "waiting", but the policy result says that someone had to approve.
      expect(follow({ state: "quotes_requested" }, { state: "paid", outcome: "NEEDS_OWNER" })[1]).toEqual(["Approved $4,780.80", "Paid $4,780.80"]);
      expect(follow(waiting, { state: "declined" }, { state: "declined" })).toEqual([[], ["Approved $4,780.80"], []]);
    });

    it("tells a denial, and never calls an expired approval a denial", () => {
      expect(follow(waiting, { state: "denied" }, { state: "denied" })).toEqual([[], ["Denied"], []]);
      expect(follow(waiting, { state: "denied", reason_codes: ["APPROVAL_EXPIRED"] })).toEqual([[], ["Expired"]]);
    });

    it("claims no approval where none was needed or given, and no payment that isn't known", () => {
      expect(follow({ state: "awarded", outcome: "APPROVE_WITHIN_LIMIT" }, { state: "checkout_pending", outcome: "APPROVE_WITHIN_LIMIT" }, { state: "paid", outcome: "APPROVE_WITHIN_LIMIT" })).toEqual([[], [], ["Paid $4,780.80"]]);
      for (const state of ["blocked", "frozen", "not_found", "awarded"]) expect(follow(waiting, { state }), state).toEqual([[], []]);
      expect(follow({ state: "quotes_requested" }, { state: "outcome_unknown" })).toEqual([[], []]);
    });

    it("doesn't repeat what happened before the page was loaded, and uses the authority's time", () => {
      expect(follow({ state: "paid", outcome: "NEEDS_MANAGER" }, { state: "paid", outcome: "NEEDS_MANAGER" })).toEqual([[], []]);
      // Created on this page, then paid while its tab was hidden: the first answer is news.
      expect(news({ read: true }, { state: "paid", outcome: "APPROVE_WITHIN_LIMIT" }, x)).toHaveLength(1);
      expect(news({ read: true }, { state: "paid", outcome: "ESCALATE_REVIEW" }, x)).toHaveLength(2);
      const told = {};
      news(told, waiting, x);
      const [row] = news(told, { state: "denied", updated_at: "2026-12-01T10:00:00Z" }, x);
      expect(row).toMatchObject({ key: decisionKey(QUOTES), at: Date.parse("2026-12-01T10:00:00Z") });
    });
  });

  it("follows one purchase from its two writes, keeping both IDs; a refused write changes nothing", () => {
    const post = (id: string) => ({ method: "POST", headers: { "idempotency-key": id } });
    const origin = "https://buyer.test";
    const create = purchaseWrite("/api/requisitions", post(ID), origin);
    const quotes = purchaseWrite("/api/requisitions/req_1/quote-requests", post(QUOTES), origin);
    expect(create).toEqual({ kind: "create", request_id: ID, requisition_id: null });
    for (const [input, init] of [["/api/requisitions", { method: "GET" }], ["https://evil.test/api/requisitions", post(ID)], ["/api/approvals/x/decision", post(ID)], ["/api/requisitions", { method: "POST", headers: {} }], ["/api/requisitions", undefined]] as const) expect(purchaseWrite(input, init, origin)).toBeNull();
    const one = record([], create, 201, { requisition_id: "req_1" });
    expect(record(one, quotes, 409, {})).toBe(one);
    expect(record(one, quotes, 202, {})).toEqual([{ requisition_id: "req_1", create_id: ID, quote_id: QUOTES }]);
    expect(record([], create, 0, null)).toEqual([{ requisition_id: null, create_id: ID, quote_id: null }]);
  });

  it("watches without touching the request, the response or the error", async () => {
    const response = Response.json({ requisition_id: "req_1" }, { status: 201 });
    const send = vi.fn(async () => response);
    const win = { fetch: send as unknown as typeof fetch, location: { origin: "https://buyer.test" } };
    const seen = vi.fn();
    watchWrites(win, seen);
    const init = { method: "POST", headers: { "idempotency-key": ID }, body: "{}" };
    expect(await win.fetch("/api/requisitions", init)).toBe(response);
    expect(send).toHaveBeenCalledExactlyOnceWith("/api/requisitions", init);
    expect(await response.json()).toEqual({ requisition_id: "req_1" });
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(expect.objectContaining({ request_id: ID }), 201, { requisition_id: "req_1" }));
    const broken = { fetch: lost() as unknown as typeof fetch, location: win.location };
    watchWrites(broken, seen);
    await expect(broken.fetch("/api/requisitions", init)).rejects.toThrow("network");
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ request_id: ID }), 0, null);
  });

  it("puts the request ID in the Verifier link's fragment, which is never sent to a server", () => {
    const url = new URL(verifierLink("https://verifier.test/", ID));
    expect([url.search, url.hash]).toEqual(["", `#request_id=${ID}`]);
  });
});
