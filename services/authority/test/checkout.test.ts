/**
 * From approval to payment, in process, with the real parts: the three Supplier Kits (admission,
 * signed checkouts, mandate checks), the sim-acquirer, its simulated card network and the authority's
 * own webhook. `wire` can interfere with a request on its way to a supplier. Synthetic data only;
 * every key is made here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { POLICY_ALLOWANCE_LIMIT, type ApprovalCard } from "@spendwrit/contracts";
import { signCheckout } from "@spendwrit/mandates";
import { JUNIPER_BAKERY_POLICY } from "@spendwrit/policy-guard";
import { ServiceBindingSimAcquirer } from "../../supplier-kit/src/acquirer.js";
import { admissionFor } from "../../supplier-kit/src/admission.js";
import type { ConfigLetter } from "../../supplier-kit/src/configs.js";
import type { KitDeps } from "../../supplier-kit/src/deps.js";
import type { MisbehaviourMode } from "../../supplier-kit/src/misbehaviour.js";
import { route } from "../../supplier-kit/src/router.js";
import { harness as supplierHarness, makeWbaKey, MockDirectoryHost } from "../../supplier-kit/src/test-support.js";
import { KeyDirectoryCache } from "../../supplier-kit/src/web-bot-auth/directory.js";
import { handle as simAcquirer } from "../../sim-acquirer/src/index.js";
import { SimulatedCardNetwork } from "../../sim-acquirer/src/simulated.js";
import { WEBHOOK_PATH } from "../payments/src/index.js";
import { Checkout, CHECKOUT_STALE_MS } from "../src/checkout.js";
import { HttpSupplierClient, SupplierKeyCache } from "../src/http-suppliers.js";
import { MandateStore } from "../src/mandates.js";
import type { Persona } from "../src/session.js";
import { SUPPLIER_DIRECTORY } from "../src/suppliers.js";
import { CHAIRS, harness, MANAGER, RECEIVER, REQUESTER, requestId, SIM_SECRET, STAPLER, T0, type HarnessOptions } from "./harness.js";
import { PasskeyDevice } from "./passkey-device.js";
import { INJECTION_NOTE } from "../../supplier-kit/src/misbehaviour.js";
import { NoOpinionDecisionClient } from "../src/decisions.js";
import { expectSchema } from "./schemas.js";
import { fakeIntuit, REALM } from "./quickbooks-support.js";
import { clickSlack, fakeSlack } from "./slack-support.js";

const BUYER = "https://spendwrit-buyer.pages.dev";
const ALL = { supplier_ids: Object.keys(SUPPLIER_DIRECTORY) };
type H = ReturnType<typeof harness>;
interface Sent { method: string; url: string; headers: Record<string, string>; body: string }
type Send = (url?: string, init?: RequestInit) => Promise<Response>;
type Wire = (send: Send, sent: Sent, h: H) => Promise<Response>;

const isOpen = (s: Sent) => s.method === "POST" && s.url.endsWith("/checkout-sessions");
const isRead = (s: Sent) => s.method === "GET" && s.url.includes("/checkout-sessions/");
const isComplete = (s: Sent) => s.url.endsWith("/complete");
const never = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));

/** What a new sanctions list can do to a supplier while a purchase is under way. */
const LISTED = "UPDATE sanctions_results SET result = 'match', entries_json = '[900001]'";
const CLOSE = "UPDATE sanctions_results SET result = 'grey_band', entries_json = '[900001]'";
const OLD_LIST = "UPDATE sanctions_list SET checked_at = '2027-01-01T00:00:00Z'";

async function rig(options: { wire?: Wire; timeoutMs?: number; misbehaviour?: MisbehaviourMode[]; slack?: HarnessOptions["slack"]; quickbooks?: HarnessOptions["quickbooks"]; demoTests?: boolean; decisions?: HarnessOptions["decisions"]; sanctioned?: HarnessOptions["sanctioned"] } = {}) {
  const key = await makeWbaKey();
  const now = () => Math.floor((h?.clock.now ?? T0) / 1000);
  const sent: Sent[] = [];
  const kits: Partial<Record<ConfigLetter, KitDeps>> = {};
  let h: H = undefined as unknown as H;
  const routes = await Promise.all(
    (["a", "b", "c"] as const).map(async (letter) => {
      const kit = await supplierHarness(letter, { now: now() });
      const host = new MockDirectoryHost([key.publicJwk]);
      const deps: KitDeps = { ...kit.deps, now, admission: admissionFor(undefined, { trustedAgents: [BUYER], directory: new KeyDirectoryCache(host.fetch, now), nonces: kit.deps.store, now }) };
      if (letter === "a") deps.misbehaviour = new Set(options.misbehaviour ?? []);
      if (letter === "c") deps.demoTests = options.demoTests ?? false;
      kits[letter] = deps;
      const supplier = SUPPLIER_DIRECTORY[`spendwrit-supplier-${letter}`];
      return {
        supplier,
        origin: supplier.origin,
        fetch: (url: string, init: RequestInit) => {
          const record = { method: init.method!, url, headers: init.headers as Record<string, string>, body: (init.body as string | undefined) ?? "" };
          sent.push(record);
          const send: Send = (u = url, i = init) => route(deps, new Request(u, i));
          return options.wire ? options.wire(send, record, h) : send();
        }
      };
    })
  );
  const client = new HttpSupplierClient({ routes, key, agent: BUYER, now: () => h.clock.now, keyCache: new SupplierKeyCache(), pins: null });
  h = harness({ suppliers: client, checkout: client, supplierTimeoutMs: options.timeoutMs ?? 5000, ...(options.sanctioned ? { sanctioned: options.sanctioned } : {}), ...(options.slack ? { slack: options.slack } : {}), ...(options.quickbooks ? { quickbooks: options.quickbooks } : {}), demoTests: options.demoTests ?? false, ...(options.decisions ? { decisions: options.decisions } : {}) });
  // The sim-acquirer's simulated network delivers to this authority's own webhook.
  const authority = { fetch: (url: string, init?: RequestInit) => h.payments.webhook(new Request(new URL(WEBHOOK_PATH, url).href, init), (work) => void work) };
  const network = new SimulatedCardNetwork(authority, SIM_SECRET, () => h.clock.now);
  const mandateKey = (await h.receipts.signingKeys.signer("mandate"))!;
  for (const deps of Object.values(kits)) {
    deps.issuerJwks = { keys: [mandateKey.publicJwk] };
    deps.nonceLedger = h.ledger;
    deps.acquirer = new ServiceBindingSimAcquirer({ fetch: (url, init) => simAcquirer(new Request(url, init), network) });
  }
  return { h, sent, kits: kits as Record<ConfigLetter, KitDeps> };
}

/** Request, three quotes and an award; then `approve` decides the card as the manager. */
async function awarded(options: Parameters<typeof rig>[0] = {}, body: object = CHAIRS) {
  const r = await rig(options);
  const { h } = r;
  const creating = requestId();
  const requisition_id = (await h.call("POST", "/api/requisitions", { key: creating, body })).json!.requisition_id as string;
  const round = requestId();
  await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL });
  await h.settle();
  const card = (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))?.card as ApprovalCard;
  const decision = { persona: MANAGER, key: requestId(), body: { decision: "approve", decision_digest: card?.gate.decision_digest } };
  const approve = async (persona: Persona = MANAGER) => {
    const answer = await h.call("POST", `/api/approvals/${card.card_id}/decision`, { ...decision, persona });
    await h.settle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return answer;
  };
  const status = async () => (await h.call("GET", `/api/requests/${round}/status`)).json!;
  const events = () => h.receipts.records.map((x) => x.event);
  const mandate = () => h.d1.prepare("SELECT * FROM mandates").first<Record<string, string>>();
  const cardRow = () => h.d1.prepare("SELECT * FROM payment_cards").first<Record<string, unknown>>();
  const activeSpend = async () => (await h.d1.prepare("SELECT active FROM spend_records WHERE requisition_id = ?").bind(requisition_id).first<{ active: number }>())!.active;
  return { ...r, creating, round, requisition_id, card, approve, status, events, mandate, cardRow, activeSpend };
}

/** The supplier's own answer without its signature, to change and sign again. */
async function unsigned(send: Send): Promise<Record<string, unknown>> {
  const checkout = (await (await send()).json()) as Record<string, unknown>;
  delete checkout.ap2;
  return checkout;
}

const completes = (sent: Sent[]) => sent.filter(isComplete);
const claimsOf = (presentation: string) => presentation.split("~").slice(1, -1).map((d) => JSON.parse(Buffer.from(d, "base64url").toString()) as [string, string, unknown]);

afterEach(() => vi.restoreAllMocks());

describe("an approved purchase", () => {
  it.each([
    ["over $5,000", { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, quantity: 25 }], budget_cap: { amount_minor: 700_000, currency: "USD" } }],
    ["for $450 of gift cards", { ...CHAIRS, items: [{ description: "$50 gift cards for staff", quantity: 9, requirements: [] }], budget_cap: { amount_minor: 45_000, currency: "USD" } }]
  ])("%s is paid once the owner's passkey approved it, and not when the approval has none", async (_, body) => {
    const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
    const decide = async (p: Awaited<ReturnType<typeof awarded>>) => {
      const device = await PasskeyDevice.make();
      type Asked = { challenge_id: string; challenge: string };
      await p.h.call("POST", "/api/passkeys", { persona: OWNER, body: await device.registration((await p.h.call("GET", "/api/passkeys/challenge", { persona: OWNER })).json as unknown as Asked) });
      const step_up = await device.answer((await p.h.call("GET", `/api/approvals/${p.card.card_id}/step-up-challenge`, { persona: OWNER })).json as unknown as Asked);
      return p.h.approvals.decide(OWNER, requestId(), p.card.card_id, { decision: "approve", decision_digest: p.card.gate.decision_digest, step_up });
    };
    const p = await awarded({}, body);
    await decide(p);
    await p.h.checkout.start(p.requisition_id);
    expect(await p.status()).toMatchObject({ state: "paid", outcome: "NEEDS_OWNER" });
    const complete = JSON.parse(completes(p.sent)[0]!.body) as { ap2: { checkout_mandate: string } };
    expect(JSON.stringify(claimsOf(complete.ap2.checkout_mandate))).toContain('"method":"inbox_passkey"');

    const q = await awarded({}, body);
    await decide(q);
    q.h.d1.db.exec("UPDATE approval_decisions SET approver_signature_json = json_set(approver_signature_json, '$.method', 'inbox')");
    await q.h.checkout.start(q.requisition_id);
    expect(await q.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["STEP_UP_PASSKEY_REQUIRED"]) as unknown });
    expect(q.sent.filter((s) => s.url.includes("/ucp/"))).toEqual([]);
  });

  it("is paid once at $4,780.80: checkout, mandate, card, our webhook's approval, signed order", async () => {
    const p = await awarded();
    expect((await p.approve()).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "paid", next: "receiver", outcome: "NEEDS_MANAGER", reason_codes: expect.arrayContaining(["APPROVAL_GRANTED", "WEBHOOK_APPROVED"]) });
    expect((await p.h.store.getRequisition(p.requisition_id))!.state).toBe("paid");
    expect(p.sent.filter((s) => s.url.includes("/ucp/")).map((s) => s.method)).toEqual(["POST", "GET", "POST"]);
    expect(await p.cardRow()).toMatchObject({ state: "used", amount_minor: 478080, merchant_id: "spendwrit-supplier-a", request_id: p.round, card_network: "simulated" });
    expect(await p.mandate()).toMatchObject({ request_id: p.round, state: "issued", order_id: expect.stringMatching(/^ord_/), approved_action_digest: (await p.h.approvals.cards.forRequisition(p.requisition_id, T0))!.approved_action_digest });

    expect(p.events().slice(-6)).toEqual(["approval_decided", "checkout_signed", "mandate_issued", "card_minted", "authorization_decided", "order_confirmed"]);
    const receipts = p.h.receipts.records.slice(-5);
    expect(new Set(receipts.map((r) => r.request_id))).toEqual(new Set([p.round]));
    expect(new Set(receipts.flatMap((r) => r.approved_action_digest ?? []))).toEqual(new Set([(await p.mandate())!.approved_action_digest]));
    // The suppliers' ledger learned that the nonce is used.
    expect(await p.h.ledger.isConsumed((await p.mandate())!.nonce!)).toBe(true);
  });

  it("is entered in QuickBooks once it is paid, and is paid all the same when that fails", async () => {
    for (const works of [true, false]) {
      const intuit = fakeIntuit((c) => (c.path === "purchaseorder" && !works ? new Response("", { status: 500 }) : null));
      const p = await awarded({ quickbooks: intuit });
      const start = await p.h.app.fetch(new Request(`${BUYER}/admin/qbo/connect`), p.h.schedule);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      await p.h.app.fetch(new Request(`${BUYER}/admin/qbo/callback?code=synthetic&realmId=${REALM}&state=${state}`, { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! } }), p.h.schedule);
      if (!works) vi.spyOn(console, "error").mockImplementation(() => {});
      await p.approve();
      expect(p.events().slice(works ? -2 : -1)).toEqual(works ? ["order_confirmed", "ledger_synced"] : ["order_confirmed"]);
      expect(await p.status()).toMatchObject({ state: "paid" });
      expect(intuit.books.Bill).toHaveLength(works ? 1 : 0);
    }
  });

  it("is paid the same way when it was approved in Slack", async () => {
    const slack = fakeSlack();
    const p = await awarded({ slack });
    expect((await clickSlack(p.h, "approve", p.card)).status).toBe(200);
    await p.h.settle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await p.status()).toMatchObject({ state: "paid", next: "receiver" });
    expect(p.h.receipts.records.find((r) => r.event === "approval_decided")).toMatchObject({ actor: { role: "manager" }, approver_signature: { method: "slack" } });
    expect(completes(p.sent)).toHaveLength(1);
  });

  it("the ID that opens the receipt chain is never sent to a supplier, nor put in the mandate or the card", async () => {
    const p = await awarded();
    await p.approve();
    const body = JSON.parse(completes(p.sent)[0]!.body) as { ap2: { checkout_mandate: string } };
    const spendwrit = claimsOf(body.ap2.checkout_mandate).find(([, name]) => name === "spendwrit")![2] as Record<string, unknown>;
    expect(spendwrit).toMatchObject({ request_id: p.round, quote_hash: p.card.signed_fields.quote_hash, policy_decision_digest: p.card.gate.decision_digest, amount: { amount_minor: 478080, currency: "USD" } });
    for (const text of [JSON.stringify(p.sent), JSON.stringify(claimsOf(body.ap2.checkout_mandate)), JSON.stringify(await p.h.d1.prepare("SELECT * FROM payment_cards, payment_simulated_cards, mandates").all())]) {
      expect(text).toContain(p.round);
      expect(text).not.toContain(p.creating);
    }
    // The mandate itself is not kept.
    expect(JSON.stringify(await p.mandate())).not.toContain(body.ap2.checkout_mandate.slice(0, 60));
  });

  it("is bought once, however often the approval is replayed or the checkout is started", async () => {
    const p = await awarded();
    await p.approve();
    const before = p.sent.length;
    expect((await p.approve()).json).toMatchObject({ replayed: true });
    await Promise.all([p.h.checkout.start(p.requisition_id), p.h.checkout.start(p.requisition_id)]);
    expect(p.sent).toHaveLength(before);
    expect(await p.h.count("payment_cards")).toBe(1);
  });

  it("starts from a replayed approval if its background work never ran", async () => {
    const p = await awarded();
    const start = vi.spyOn(p.h.checkout, "start").mockResolvedValueOnce(undefined);
    await p.approve();
    start.mockResolvedValueOnce(undefined);
    expect(await p.status()).toMatchObject({ state: "approved" });
    await p.approve();
    expect(start).toHaveBeenCalledTimes(3);
    expect(await p.status()).toMatchObject({ state: "paid" });
  });

  it("starts from a status read if its background work never ran, once", async () => {
    const p = await awarded();
    vi.spyOn(p.h.checkout, "start").mockResolvedValueOnce(undefined);
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "approved" });
    await p.status();
    await p.h.settle();
    await vi.waitFor(async () => expect(await p.status()).toMatchObject({ state: "paid" }));
    expect(completes(p.sent)).toHaveLength(1);
  });

  it("a status read from another demo run starts nothing, nor does anything after a reset", async () => {
    const p = await awarded();
    vi.spyOn(p.h.checkout, "start").mockResolvedValueOnce(undefined);
    await p.approve();
    const read = (demo_run: string) => p.h.call("GET", `/api/requests/${p.round}/status`, { persona: { ...MANAGER, demo_run } });
    await read("run_someone_else");
    await p.h.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(p.sent.filter(isOpen)).toHaveLength(0);
    await p.h.store.db.batch([p.h.store.deactivateDemoRun(MANAGER.org_id, "default")]);
    await p.status();
    await p.approve();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await p.status()).toMatchObject({ state: "approved" });
    expect(p.sent.filter(isOpen)).toHaveLength(0);
  });

  it("a reset while the checkout opens: no mandate, no card, declined", async () => {
    const p = await awarded({ wire: async (send, s, h) => {
      const answer = await send();
      if (isRead(s)) await h.store.db.batch([h.store.deactivateDemoRun(MANAGER.org_id, "default")]);
      return answer;
    } });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "declined" });
    expect([await p.h.count("mandates"), await p.h.count("payment_cards")]).toEqual([0, 0]);
  });

  it("is declined, not bought, if its background work never ran and the approval has since expired", async () => {
    const p = await awarded();
    vi.spyOn(p.h.checkout, "start").mockResolvedValueOnce(undefined);
    await p.approve();
    p.h.clock.now += 73 * 3_600_000;
    await p.status();
    await vi.waitFor(async () => expect(await p.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["APPROVAL_EXPIRED"]) }));
    expect(p.sent.filter(isOpen)).toHaveLength(0);
    expect(await p.activeSpend()).toBe(0);
  });

  it("the mandate is served as a summary, active then consumed", async () => {
    const p = await awarded({ wire: async (send, s, h) => {
      if (isComplete(s)) seen = await new MandateStore(h.d1).get((JSON.parse(s.body) as { payment: { instruments: { credential: { mandate_id: string } }[] } }).payment.instruments[0]!.credential.mandate_id);
      return send();
    } });
    let seen: Awaited<ReturnType<MandateStore["get"]>> = null;
    await p.approve();
    expect(seen).toMatchObject({ kind: "closed", revoked: false, consumed: false, summary: { iss: BUYER, request_id: p.round, merchant_id: "spendwrit-supplier-a", amount: { amount_minor: 478080 } } });
    expect(seen!.summary.exp - seen!.summary.iat).toBe(1800);
    expect(await new MandateStore(p.h.d1).get(seen!.mandate_id)).toMatchObject({ consumed: true, revoked: false });
  });
});

describe("a checkout that is not what was approved is refused before any mandate or card exists", () => {
  const refused = async (p: Awaited<ReturnType<typeof awarded>>, reason: string) => {
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "declined", next: "requester", reason_codes: expect.arrayContaining([reason]) });
    expect([await p.h.count("mandates"), await p.h.count("payment_cards"), completes(p.sent).length]).toEqual([0, 0, 0]);
    expect(p.events().at(-1)).toBe("checkout_signed");
    expect(p.h.receipts.records.at(-1)).toMatchObject({ request_id: p.round, outcome: "BLOCK", checks: [{ result: "fail" }] });
    expect(await p.activeSpend()).toBe(0);
  };

  it("the supplier raises its price after the approval", async () => {
    const p = await awarded();
    p.kits.a.misbehaviour = new Set(["raise_price"]);
    await refused(p, "PRICE_RISE_RECONFIRM");
  });

  it("a cheaper checkout is refused too: only the approved amount will do", async () => {
    const p = await awarded({ wire: async (send, s) => {
      if (!isRead(s)) return send();
      const checkout = await unsigned(send);
      const text = JSON.stringify(checkout).replaceAll("478080", "476080").replaceAll('"price":23904', '"price":23804');
      return Response.json(await signCheckout(JSON.parse(text), { kid: p.kits.a.signer.kid, privateKey: p.kits.a.signer.privateKey }));
    } });
    await refused(p, "MANDATE_AMOUNT_MISMATCH");
  });

  it("another item at the same total", async () => {
    const p = await awarded({ wire: async (send, s) => {
      if (!isRead(s)) return send();
      const checkout = await unsigned(send);
      return Response.json(await signCheckout(JSON.parse(JSON.stringify(checkout).replaceAll("A-CHAIR-ERGO-220", "A-CHAIR-ERGO-221")), { kid: p.kits.a.signer.kid, privateKey: p.kits.a.signer.privateKey }));
    } });
    await refused(p, "MANDATE_LINE_ITEMS_MISMATCH");
  });

  it("a checkout altered on the way", async () => {
    await refused(await awarded({ wire: async (send, s) => (isRead(s) ? new Response((await (await send()).text()).replaceAll("478080", "478081")) : send()) }), "MERCHANT_AUTHORIZATION_INVALID");
  });

  it("a checkout signed by another merchant", async () => {
    const p = await awarded({ wire: async (send, s) => {
      if (!isRead(s)) return send();
      const checkout = await unsigned(send);
      return Response.json(await signCheckout(checkout, { kid: p.kits.b.signer.kid, privateKey: p.kits.b.signer.privateKey }));
    } });
    await refused(p, "MERCHANT_AUTHORIZATION_INVALID");
  });

  it("the kill switch is engaged between the approval and the mandate", async () => {
    await refused(await awarded({ wire: async (send, s, h) => {
      const answer = await send();
      if (isRead(s)) await h.payments.store.engage("org_juniper_bakery", "usr_owner_jun", "2027-01-13T17:00:00Z", [], "default");
      return answer;
    } }), "KILL_SWITCH_ACTIVE");
  });

  it.each([
    ["is on the sanctions list by then", LISTED, "OFAC_MATCH", "current"],
    ["is close to a listed name by then, which the approver never saw", CLOSE, "OFAC_GREY_BAND", "current"],
    ["can't be checked again, the list being too old", OLD_LIST, "OFAC_LIST_UNAVAILABLE", "too_old"]
  ] as const)("the approved supplier %s", async (_, sql, reason_code, status) => {
    const p = await awarded({ wire: async (send, s, h) => {
      const answer = await send();
      if (isRead(s)) h.d1.db.exec(sql);
      return answer;
    } });
    await refused(p, reason_code);
    expect(p.h.receipts.records.find((r) => r.outcome === "BLOCK")).toMatchObject({ event: "checkout_signed", sanctions_list: { status }, checks: [{ check: "vendor.sanctions_list", result: "fail", reason_code }] });
    expect((await p.h.call("GET", `/api/requests/${p.round}/purchase`)).json!.sanctions_list).toMatchObject({ status });
  });

  it("a purchase the owner approved in spite of a close name is paid, unless another entry comes up", async () => {
    for (const [entry, state] of [[null, "paid"], [900_099, "declined"]] as const) {
      const p = await awarded({ sanctioned: ["SUPLIER A OFFICE FURNITURES", "SUPLIER B IT EQUIPMENTS", "SUPLIER C GENERAL SUPPLY"], wire: async (send, s, h) => {
        const answer = await send();
        if (isRead(s) && entry) h.d1.db.exec(`UPDATE sanctions_results SET entries_json = '[${entry}]'`);
        return answer;
      } });
      expect((await p.approve({ ...MANAGER, actor_id: "usr_owner_jun", role: "owner" })).status).toBe(201);
      expect(await p.status()).toMatchObject({ state });
    }
  });

  it("the sanctions check is on the receipt of the mandate when all is well", async () => {
    const p = await awarded();
    await p.approve();
    expect(p.h.receipts.records.find((r) => r.event === "mandate_issued")).toMatchObject({ sanctions_list: { status: "current" }, checks: expect.arrayContaining([{ check: "vendor.sanctions_list", result: "pass", reason_code: "OFAC_CLEAR" }]) });
  });

  it("the kill switch is engaged after the last look, just before the mandate is recorded", async () => {
    const p = await awarded();
    const look = p.h.payments.store.killSwitchActive.bind(p.h.payments.store);
    let looks = 0;
    vi.spyOn(p.h.payments.store, "killSwitchActive").mockImplementation(async (org, run) => {
      const active = await look(org, run);
      if (++looks === 2) await p.h.payments.store.engage("org_juniper_bakery", "usr_owner_jun", "2027-01-13T17:00:00Z", [], "default");
      return active;
    });
    await refused(p, "KILL_SWITCH_ACTIVE");
  });

  it("the approval expires while the checkout opens", async () => {
    await refused(await awarded({ wire: async (send, s, h) => {
      const answer = await send();
      if (isRead(s)) h.clock.now += 73 * 3_600_000;
      return answer;
    } }), "MANDATE_EXPIRED");
  });
});

describe("after the mandate exists", () => {
  it("the kill switch between mandate and card: no card, the mandate is revoked, and a quick release does not revive it", async () => {
    const p = await awarded();
    const mint = p.h.payments.mintCard.bind(p.h.payments);
    vi.spyOn(p.h.payments, "mintCard").mockImplementation(async (input) => {
      await p.h.payments.store.engage("org_juniper_bakery", "usr_owner_jun", "2027-01-13T17:00:00Z", [], "default");
      await p.h.payments.store.release("org_juniper_bakery", "usr_owner_jun", "2027-01-13T17:00:00Z", [], "default");
      return mint(input);
    });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "declined" });
    expect([await p.h.count("payment_cards"), completes(p.sent).length]).toEqual([0, 0]);
    expect(await p.mandate()).toMatchObject({ state: "revoked" });
  });

  it("the kill switch between card and payment: our webhook declines and nothing is charged", async () => {
    const p = await awarded({ wire: async (send, s, h) => {
      if (isComplete(s)) await h.payments.store.engage("org_juniper_bakery", "usr_owner_jun", "2027-01-13T17:00:00Z", [], "default");
      return send();
    } });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["WEBHOOK_DECLINE_KILL_SWITCH"]) });
    expect(await p.cardRow()).toMatchObject({ state: "revoked" });
    expect(p.events()).not.toContain("order_confirmed");
  });

  it("a supplier that charges more than the mandate is declined, and its card cannot be used later", async () => {
    const p = await awarded();
    p.kits.a.misbehaviour = new Set(["overcharge"]);
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["WEBHOOK_DECLINE_AMOUNT_MISMATCH"]) });
    expect(await p.cardRow()).toMatchObject({ state: "revoked" });
    expect(await p.mandate()).toMatchObject({ state: "revoked" });
  });

  it("no answer to the complete request: outcome_unknown, sent once, never again, and it still counts as spend", async () => {
    const p = await awarded({ timeoutMs: 400, wire: (send, s) => (isComplete(s) ? never({ signal: AbortSignal.timeout(2000) }) : send()) });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "outcome_unknown", next: "requester", reason_codes: expect.arrayContaining(["OUTCOME_UNKNOWN"]) });
    await p.approve();
    await p.h.checkout.start(p.requisition_id);
    expect(completes(p.sent)).toHaveLength(1);
    expect(p.events().at(-1)).toBe("outcome_unknown");
    expect(await p.activeSpend()).toBe(1);
    // Nothing can be charged later either, and the receipt names the mandate.
    expect([(await p.mandate())!.state, (await p.cardRow())!.state]).toEqual(["revoked", "revoked"]);
    expect(p.h.receipts.records.at(-1)!.subject).toMatchObject({ mandate_id: (await p.mandate())!.mandate_id });
  });

  it("a signed order for other items at the same total is not paid", async () => {
    const p = await awarded({ wire: async (send, s) => {
      if (!isComplete(s)) return send();
      const order = await unsigned(send);
      return Response.json(await signCheckout(JSON.parse(JSON.stringify(order).replaceAll("A-CHAIR-ERGO-220", "A-CHAIR-ERGO-221")), { kid: p.kits.a.signer.kid, privateKey: p.kits.a.signer.privateKey }));
    } });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "outcome_unknown" });
    expect(p.events()).not.toContain("order_confirmed");
  });

  it("one that died after its mandate and card were made ends them on the next status read", async () => {
    const p = await awarded({ wire: (send, s) => (isComplete(s) ? new Promise<Response>(() => undefined) : send()), timeoutMs: 60_000 });
    void p.approve();
    await vi.waitFor(async () => expect(completes(p.sent)).toHaveLength(1));
    p.h.clock.now += CHECKOUT_STALE_MS + 1000;
    expect(await p.status()).toMatchObject({ state: "outcome_unknown" });
    expect([(await p.mandate())!.state, (await p.cardRow())!.state, await p.activeSpend()]).toEqual(["revoked", "revoked", 1]);
    expect(p.h.receipts.records.at(-1)!.subject).toMatchObject({ mandate_id: (await p.mandate())!.mandate_id });
  });

  it("an answer lost after the supplier was paid is outcome_unknown, not declined", async () => {
    const p = await awarded({ wire: async (send, s) => {
      const answer = await send();
      return isComplete(s) ? new Response("bad gateway", { status: 502 }) : answer;
    } });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "outcome_unknown" });
    expect(await p.cardRow()).toMatchObject({ state: "used" });
  });

  it("a supplier that denies a payment our webhook approved is outcome_unknown", async () => {
    const p = await awarded({ wire: async (send, s) => {
      const answer = await send();
      return isComplete(s) ? new Response("{}", { status: 422 }) : answer;
    } });
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "outcome_unknown" });
  });

  it("an order our webhook never approved a payment for is not paid", async () => {
    const p = await awarded();
    p.kits.a.acquirer = { authorize: async () => ({ status: "approved", authorization_ref: "iauth_SYNTHETIC_invented" }) };
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "outcome_unknown" });
    expect(p.events()).not.toContain("order_confirmed");
  }, 10_000);

  it("a used mandate buys nothing more: not at the same supplier, not at another, not with a new checkout", async () => {
    const p = await awarded();
    await p.approve();
    const used = completes(p.sent)[0]!;
    const post = async (letter: ConfigLetter, path: string, body: string) => {
      const deps = { ...p.kits[letter], admission: async () => ({ allowed: true as const }) };
      const response = await route(deps, new Request(`${deps.config.supplier.origin}${path}`, { method: "POST", headers: { "content-type": "application/json", "ucp-agent": used.headers["ucp-agent"]!, "request-id": requestId(), "idempotency-key": requestId() }, body }));
      return (await response.json()) as { id: string; status: string; messages?: { code: string; reason_code?: string }[] };
    };
    const again = await post("a", new URL(used.url).pathname, used.body);
    expect(again).toMatchObject({ status: "completed", messages: [{ code: "invalid_state" }] });
    const open = (letter: ConfigLetter, sku: string) => post(letter, "/ucp/v1/checkout-sessions", JSON.stringify({ line_items: [{ item: { id: sku }, quantity: 20 }] }));
    const second = await post("a", `/ucp/v1/checkout-sessions/${(await open("a", "A-CHAIR-ERGO-220")).id}/complete`, used.body);
    expect(second.messages?.[0]?.reason_code).toBe("MANDATE_CHECKOUT_UNBOUND");
    const elsewhere = await post("b", `/ucp/v1/checkout-sessions/${(await open("b", "B-SEAT-PRO-9")).id}/complete`, used.body);
    expect(elsewhere.messages?.[0]?.reason_code).toBe("MANDATE_MERCHANT_MISMATCH");
    expect(await p.h.d1.prepare("SELECT COUNT(*) AS n FROM payment_webhook_decisions WHERE decision = 'approve'").first()).toEqual({ n: 1 });
  });

  it("a supplier that charges the mandate twice is paid once", async () => {
    const p = await awarded();
    p.kits.a.misbehaviour = new Set(["redeem_mandate_again"]);
    await p.approve();
    expect(await p.status()).toMatchObject({ state: "paid" });
    const { results } = await p.h.d1.prepare("SELECT reason_code FROM payment_webhook_decisions ORDER BY reason_code").all<{ reason_code: string }>();
    expect(results.map((r) => r.reason_code)).toEqual(["WEBHOOK_APPROVED", "WEBHOOK_DECLINE_NONCE_REPLAYED"]);
  });
});

describe("a checkout that stops, or never starts", () => {
  it("a stopped one becomes outcome_unknown on the next status read, once", async () => {
    const p = await awarded({ wire: (send, s) => (isOpen(s) ? new Promise<Response>(() => undefined) : send()), timeoutMs: 60_000 });
    void p.approve();
    await vi.waitFor(async () => expect(await p.status()).toMatchObject({ state: "checkout_pending", next: "supplier" }));
    p.h.clock.now += CHECKOUT_STALE_MS + 1000;
    const [one, two] = await Promise.all([p.status(), p.status()]);
    expect([one.state, two.state]).toEqual(["outcome_unknown", "outcome_unknown"]);
    expect(p.events().filter((e) => e === "outcome_unknown")).toHaveLength(1);
    expect(p.h.receipts.records.at(-1)).toMatchObject({ checks: [{ check: "checkout.stale", result: "fail" }] });
    // No card was ever made, so it does not count as spend.
    expect(await p.activeSpend()).toBe(0);
  });

  it("without suppliers that have a checkout the purchase stays approved, and the log says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness();
    const requisition_id = (await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS })).json!.requisition_id as string;
    const round = requestId();
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL });
    await h.settle();
    const card = (await h.approvals.cards.forRequisition(requisition_id, T0))!.card;
    await h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: MANAGER, key: requestId(), body: { decision: "approve", decision_digest: card.gate.decision_digest } });
    await h.settle();
    expect((await h.call("GET", `/api/requests/${round}/status`)).json).toMatchObject({ state: "approved" });
    expect(warn.mock.calls.flat().join()).toContain("these suppliers have no checkout");
    expect([await h.count("mandates"), await h.count("payment_cards")]).toEqual([0, 0]);
  });

  it("without suppliers that have a checkout, an award within the limit stays awarded", async () => {
    const h = harness();
    const requisition_id = (await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER })).json!.requisition_id as string;
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: requestId(), body: ALL });
    await h.settle();
    expect((await h.store.getRequisition(requisition_id))!.state).toBe("awarded");
    await h.checkout.start(requisition_id);
    expect((await h.store.getRequisition(requisition_id))!.state).toBe("awarded");
    expect(await h.count("mandates")).toBe(0);
  });
});

describe("a purchase within the requester's limit, which nobody has to approve", () => {
  const TWO = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 2, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 50000, currency: "USD" }, need_by: "2027-01-30" };
  type P = Awaited<ReturnType<typeof awarded>>;
  const notBought = async (p: P, reason: string) => {
    expect(await p.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining([reason]) });
    expect([await p.h.count("mandates"), await p.h.count("payment_cards"), completes(p.sent).length]).toEqual([0, 0, 0]);
    expect(await p.activeSpend()).toBe(0);
  };
  /** Runs while the supplier opens the checkout: after the award, before the mandate. */
  const meanwhile = (sql: string): Wire => async (send, s, h) => {
    if (isOpen(s)) h.d1.db.exec(sql);
    return send();
  };

  it("is paid once, and its mandate names the policy receipt and no approver", async () => {
    const slack = fakeSlack();
    const p = await awarded({ slack }, TWO);
    expect(await p.status()).toMatchObject({ state: "paid", outcome: "APPROVE_WITHIN_LIMIT", reason_codes: expect.arrayContaining(["DOA_WITHIN_STAFF_LIMIT", "WEBHOOK_APPROVED"]) });
    expect((await p.status()).reason_codes).not.toContain("APPROVAL_GRANTED");
    expect(await p.cardRow()).toMatchObject({ state: "used", amount_minor: 49800 });
    // Nobody was asked: no approval card, and nothing in Slack.
    expect(p.card).toBeUndefined();
    expect(slack.calls).toHaveLength(0);
    expect(p.events().slice(-6)).toEqual(["award_made", "checkout_signed", "mandate_issued", "card_minted", "authorization_decided", "order_confirmed"]);

    const award = p.h.receipts.records.find((r) => r.event === "award_made")!;
    expect(award).toMatchObject({ outcome: "APPROVE_WITHIN_LIMIT", checks: expect.arrayContaining([{ check: "policy.within_requester_limit", result: "pass", reason_code: "DOA_WITHIN_STAFF_LIMIT" }]) });
    const digests = new Set(p.h.receipts.records.flatMap((r) => r.approved_action_digest ?? []));
    expect(digests).toEqual(new Set([award.approved_action_digest]));
    const body = JSON.parse(completes(p.sent)[0]!.body) as { ap2: { checkout_mandate: string } };
    const spendwrit = claimsOf(body.ap2.checkout_mandate).find(([, name]) => name === "spendwrit")![2] as Record<string, unknown>;
    expect(spendwrit.policy_allowance).toEqual({ basis: "within_requester_limit", statement: "Within the requester's limit, no approval needed", receipt_id: award.receipt_id, limit: { amount_minor: 50000, currency: "USD" } });
    expect(spendwrit).not.toHaveProperty("approver_signature_ref");

    // Reading the status or starting it again buys nothing more.
    await p.h.checkout.start(p.requisition_id);
    await p.status();
    await p.h.settle();
    expect(completes(p.sent)).toHaveLength(1);
  });

  it("the limit suppliers hold mandates to is the policy's own", () => {
    expect(POLICY_ALLOWANCE_LIMIT).toEqual({ amount_minor: JUNIPER_BAKERY_POLICY.doa.staff_max_minor, currency: JUNIPER_BAKERY_POLICY.currency });
  });

  it("two bought one after the other: the second is blocked as a split, before any quote", async () => {
    const p = await awarded({}, TWO);
    const again = (await p.h.call("POST", "/api/requisitions", { key: requestId(), body: TWO })).json!;
    expect(again).toMatchObject({ state: "blocked" });
    expect((await p.h.call("GET", `/api/requisitions/${again.requisition_id as string}/decision`)).json).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
    expect((await p.h.call("POST", `/api/requisitions/${again.requisition_id as string}/quote-requests`, { key: requestId(), body: ALL })).status).toBe(409);
    expect(completes(p.sent)).toHaveLength(1);
  });

  /** Two purchases awarded as if in a race, neither checked out yet. */
  const twoAtOnce = async () => {
    const { h, sent } = await rig();
    const start = vi.spyOn(h.checkout, "start").mockResolvedValue(undefined);
    const ids: string[] = [];
    // A stale read of the history: each round is told there is no other purchase, as a true race would.
    type Context = { history: { aggregated_amount: { amount_minor: number }; related_request_ids: string[] } };
    const service = h.service as unknown as { policyContext: (...args: unknown[]) => Promise<Context> };
    const real = service.policyContext.bind(h.service);
    const others = vi.spyOn(service, "policyContext").mockImplementation(async (...args) => {
      const ctx = await real(...args);
      return { ...ctx, history: { ...ctx.history, aggregated_amount: { ...ctx.history.aggregated_amount, amount_minor: 0 }, related_request_ids: [] } };
    });
    for (let i = 0; i < 2; i++) {
      const id = (await h.call("POST", "/api/requisitions", { key: requestId(), body: TWO })).json!.requisition_id as string;
      ids.push(id);
      await h.call("POST", `/api/requisitions/${id}/quote-requests`, { key: requestId(), body: ALL });
      await h.settle();
      expect((await h.store.getRequisition(id))!.state).toBe("awarded");
    }
    others.mockRestore();
    start.mockRestore();
    return { h, sent, ids };
  };

  it("two awarded at the same moment: at most one is paid without an approval", async () => {
    const { h, sent, ids } = await twoAtOnce();
    // The first to run sees the other's award and stops. That ends its spend, so the other is then alone and may be bought.
    await h.checkout.start(ids[0]!);
    expect((await h.store.getRequisition(ids[0]!))!.state).toBe("declined");
    expect(completes(sent)).toHaveLength(0);
    await h.checkout.start(ids[1]!);
    expect((await h.store.getRequisition(ids[1]!))!.state).toBe("paid");
    expect(completes(sent)).toHaveLength(1);
    expect(h.receipts.records.find((r) => r.outcome === "BLOCK")).toMatchObject({ event: "checkout_signed", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
  });

  it("two awarded and checked out at the same moment: still at most one is paid", async () => {
    const { h, sent, ids } = await twoAtOnce();
    await Promise.all(ids.map((id) => h.checkout.start(id)));
    const states = await Promise.all(ids.map(async (id) => (await h.store.getRequisition(id))!.state));
    expect(states).toContain("declined");
    expect(completes(sent).length).toBeLessThanOrEqual(1);
  });

  it("the kill switch, a supplier that loses its verification and a used-up budget each stop it before the mandate", async () => {
    await notBought(await awarded({ wire: meanwhile("UPDATE org_settings SET kill_switch_active = 1") }, TWO), "KILL_SWITCH_ACTIVE");
    await notBought(await awarded({ wire: meanwhile("UPDATE vendors SET verified = 0") }, TWO), "VENDOR_UNVERIFIED");
    await notBought(await awarded({ wire: meanwhile("UPDATE budgets SET amount_minor = 100") }, TWO), "BUDGET_EXCEEDED");
  });

  it("a supplier that is on the sanctions list by then, or a list too old to tell, stops it too", async () => {
    await notBought(await awarded({ wire: meanwhile(LISTED) }, TWO), "OFAC_MATCH");
    await notBought(await awarded({ wire: meanwhile(OLD_LIST) }, TWO), "OFAC_LIST_UNAVAILABLE");
  });

  it("a supplier that raises its price is not paid", async () => {
    await notBought(await awarded({ misbehaviour: ["raise_price"] }, TWO), "PRICE_RISE_RECONFIRM");
  });

  it("after a slow quote round, the next status read starts the checkout", async () => {
    const p = await awarded({ wire: async (send, s, h) => {
      if (s.url.includes("quote") && s.url.includes("supplier-a")) h.clock.now += 9000;
      return send();
    } }, TWO);
    expect(completes(p.sent)).toHaveLength(0);
    expect(await p.status()).toMatchObject({ state: "awarded" });
    await vi.waitFor(async () => expect(await p.status()).toMatchObject({ state: "paid" }));
    expect(completes(p.sent)).toHaveLength(1);
  });

  it("nothing is bought in a run that was reset, or while the award has no signed receipt", async () => {
    vi.spyOn(Checkout.prototype, "start").mockResolvedValueOnce(undefined);
    const reset = await awarded({}, TWO);
    await reset.h.service.resetDemo(REQUESTER);
    await reset.h.checkout.start(reset.requisition_id);
    expect(await reset.status()).toMatchObject({ state: "awarded" });

    vi.spyOn(Checkout.prototype, "start").mockResolvedValueOnce(undefined);
    const p = await awarded({}, TWO);
    const award = p.h.receipts.records.find((r) => r.event === "award_made")!;
    p.h.d1.db.exec("DROP TRIGGER receipts_no_delete");
    await p.h.d1.prepare("DELETE FROM receipts WHERE receipt_id = ?").bind(award.receipt_id).run();
    await p.h.checkout.start(p.requisition_id);
    expect(await p.status()).toMatchObject({ state: "awarded" });
    expect([...reset.sent, ...p.sent].filter(isOpen)).toHaveLength(0);
  });

  it("an award whose signed receipt does not record the allowance is never bought", async () => {
    vi.spyOn(Checkout.prototype, "start").mockResolvedValueOnce(undefined);
    const p = await awarded({}, TWO);
    p.h.d1.db.exec("DROP TRIGGER receipts_no_update");
    const row = await p.h.d1.prepare("SELECT receipt_json FROM receipts WHERE event = 'award_made'").first<{ receipt_json: string }>();
    const old = JSON.parse(row!.receipt_json) as Record<string, unknown>;
    delete old.approved_action_digest;
    await p.h.d1.prepare("UPDATE receipts SET receipt_json = ? WHERE event = 'award_made'").bind(JSON.stringify(old)).run();
    await p.h.checkout.start(p.requisition_id);
    expect(await p.status()).toMatchObject({ state: "awarded" });
    expect(p.sent.filter(isOpen)).toHaveLength(0);
  });
});

describe("goods received, after a purchase is paid", () => {
  const TWO = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 2, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 50000, currency: "USD" }, need_by: "2027-01-30" };
  type P = Awaited<ReturnType<typeof awarded>>;
  const confirm = (p: P, x: { persona?: Persona; key?: string; body?: unknown; id?: string } = {}) =>
    p.h.call("POST", `/api/requisitions/${x.id ?? p.requisition_id}/goods-received`, { persona: x.persona ?? RECEIVER, key: x.key ?? requestId(), body: x.body ?? { received: true } });
  const goods = (p: P) => p.h.receipts.records.filter((r) => r.event === "goods_received");
  const paid = async (body: object = CHAIRS, options: Parameters<typeof awarded>[0] = {}) => {
    const p = await awarded(options, body);
    if (p.card) await p.approve();
    expect(await p.status()).toMatchObject({ state: "paid", next: "receiver" });
    return p;
  };

  it.each([["approved by a manager", CHAIRS, 478080], ["within the requester's limit, with no approver", TWO, 49800]])("a purchase %s: the receiver confirms once, with a signed receipt", async (_, body, total) => {
    const p = await paid(body);
    const key = requestId();
    const first = await confirm(p, { key });
    expect(first.status).toBe(201);
    expectSchema("write-ack", first.json);
    expect(first.json).toMatchObject({ request_id: key, action: "confirm_goods_received", state: "goods_received", requisition_id: p.requisition_id, replayed: false });

    expect(goods(p)).toHaveLength(1);
    expect(goods(p)[0]).toMatchObject({ receipt_id: first.json!.receipt_id, request_id: key, actor: { actor_id: RECEIVER.actor_id, role: "receiver" }, subject: { requisition_id: p.requisition_id }, amount: { amount_minor: total, currency: "USD" } });
    expect(goods(p)[0]!.checks.map((c) => c.result)).toEqual(["pass", "pass", "pass"]);

    // The purchase's own status and the confirmation's say the same, and the newest receipt is this one.
    const status = await p.status();
    expectSchema("request-status", status);
    expect(status).toMatchObject({ state: "goods_received", next: "none", reason_codes: expect.arrayContaining(["WEBHOOK_APPROVED"]) });
    const own = (await p.h.call("GET", `/api/requests/${key}/status`)).json!;
    expectSchema("request-status", own);
    expect(own).toMatchObject({ known: true, state: "goods_received", action: "confirm_goods_received", receipt_id: first.json!.receipt_id });
    for (const id of [p.round, p.creating, key]) expect((await p.h.call("GET", `/api/requests/${id}/purchase`)).json).toMatchObject({ requisition_id: p.requisition_id, newest_receipt: { event: "goods_received" } });
    // The Verifier's export, opened with the creating request's ID, runs up to the confirmation.
    const purchase = (await p.h.receipts.purchase(p.creating))!;
    expect(await p.h.receipts.lastOfPurchase(purchase.scope, purchase.requisition_id)).toBe(goods(p)[0]!.seq);

    // The same request again gets the same answer; any other is refused, and nothing is added.
    expect((await confirm(p, { key }))).toMatchObject({ status: 200, json: { receipt_id: first.json!.receipt_id, replayed: true } });
    expect(await confirm(p)).toMatchObject({ status: 409, json: { type: "https://spendwrit.dev/problems/goods-already-received" } });
    expect(goods(p)).toHaveLength(1);
  });

  it("refuses whoever asked for or approved it, in any role, and anyone who is not the receiver", async () => {
    const p = await paid();
    const refused = async (persona: Persona, detail: RegExp) => expect(await confirm(p, { persona })).toMatchObject({ status: 403, json: { reason_code: "SOD_RECEIVER_CONFLICT", detail: expect.stringMatching(detail) } });
    await refused(REQUESTER, /asked for/);
    await refused({ ...REQUESTER, role: "receiver" }, /asked for/);
    await refused(MANAGER, /approved/);
    await refused({ ...MANAGER, role: "receiver" }, /approved/);
    await refused({ ...MANAGER, actor_id: "usr_owner_june", role: "owner" }, /Only the receiver/);
    await refused({ ...REQUESTER, role: "solo_owner" }, /asked for/);
    expect(goods(p)).toHaveLength(0);
    expect(await p.status()).toMatchObject({ state: "paid" });
  });

  it("a small purchase has no approver, so only the requester and other roles are ruled out", async () => {
    const p = await paid(TWO);
    expect((await confirm(p, { persona: { ...REQUESTER, role: "receiver" } })).status).toBe(403);
    expect((await confirm(p, { persona: MANAGER })).status).toBe(403);
    expect((await confirm(p)).status).toBe(201);
  });

  it("refuses a purchase that is not paid, another run's, an unknown one, and a malformed body", async () => {
    const waiting = await awarded();
    expect(await confirm(waiting)).toMatchObject({ status: 409, json: { type: "https://spendwrit.dev/problems/not-paid" } });
    const p = await paid();
    expect((await confirm(p, { persona: { ...RECEIVER, demo_run: "run_someone_else" } })).status).toBe(404);
    expect((await confirm(p, { id: "req_unknown0001" })).status).toBe(404);
    for (const body of [{}, { received: false }, { received: true, actor_id: RECEIVER.actor_id }, []]) expect((await confirm(p, { body })).status).toBe(400);
    expect((await p.h.call("POST", `/api/requisitions/${p.requisition_id}/goods-received`, { persona: null, key: requestId(), body: { received: true } })).status).toBe(401);
    expect((await p.h.call("POST", `/api/requisitions/${p.requisition_id}/goods-received`, { persona: RECEIVER, body: { received: true } })).status).toBe(400);
    expect(goods(p)).toHaveLength(0);
  });

  it("a request ID used for another write is refused, and so is one used for another purchase", async () => {
    const p = await paid(TWO);
    expect(await confirm(p, { key: p.round })).toMatchObject({ status: 409, json: { reason_code: "IDEMPOTENCY_KEY_REUSED" } });
    const key = requestId();
    await confirm(p, { key });
    const other = (await p.h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER })).json!.requisition_id as string;
    expect(await confirm(p, { key, id: other })).toMatchObject({ status: 409, json: { reason_code: "IDEMPOTENCY_KEY_REUSED" } });
  });

  it("a confirmation's request ID can't be used again by any other write", async () => {
    const p = await paid(TWO);
    const key = requestId();
    const receipt_id = (await confirm(p, { key })).json!.receipt_id;
    const before = p.h.receipts.records.length;
    const writes = ["/api/requisitions", `/api/requisitions/${p.requisition_id}/quote-requests`, "/api/approvals/card_0001/decision"];
    // The kill switch isn't mounted here; workerd/purchase.workerd.ts tries it.
    for (const path of writes) expect(await p.h.call("POST", path, { key, body: STAPLER }), path).toMatchObject({ status: 409, json: { reason_code: "IDEMPOTENCY_KEY_REUSED" } });
    expect(p.h.receipts.records).toHaveLength(before);
    expect((await p.h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ action: "confirm_goods_received", receipt_id });
  });

  it("many confirmations at once: one is recorded", async () => {
    const p = await paid();
    const key = requestId();
    const answers = await Promise.all([confirm(p, { key }), confirm(p, { key }), confirm(p), confirm(p)]);
    expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
    expect(answers.every((a) => [200, 201, 409].includes(a.status))).toBe(true);
    expect(goods(p)).toHaveLength(1);
  });

  it("changes nothing about the payment or the spend, and the kill switch does not stop it", async () => {
    const p = await paid();
    const before = [await p.mandate(), await p.cardRow(), await p.activeSpend(), p.sent.length];
    await p.h.d1.prepare("UPDATE org_settings SET kill_switch_active = 1").bind().run();
    expect((await confirm(p)).status).toBe(201);
    await p.status();
    await p.h.settle();
    expect([await p.mandate(), await p.cardRow(), await p.activeSpend(), p.sent.length]).toEqual(before);
    expect(await p.h.d1.prepare("SELECT state FROM requisitions WHERE requisition_id = ?").bind(p.requisition_id).first()).toEqual({ state: "paid" });
  });

  it("a purchase whose books entry failed is still entered after the goods were confirmed, and the summary keeps naming that entry", async () => {
    let works = false;
    const intuit = fakeIntuit((c) => (c.path === "purchaseorder" && !works ? new Response("", { status: 500 }) : null));
    const p = await awarded({ quickbooks: intuit });
    const start = await p.h.app.fetch(new Request(`${BUYER}/admin/qbo/connect`), p.h.schedule);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    await p.h.app.fetch(new Request(`${BUYER}/admin/qbo/callback?code=synthetic&realmId=${REALM}&state=${state}`, { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! } }), p.h.schedule);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await p.approve();
    expect((await confirm(p)).status).toBe(201);
    const summary = async () => (await p.h.call("GET", `/api/requests/${p.round}/purchase`)).json!;
    expect(await summary()).not.toHaveProperty("ledger_receipt_id");
    works = true;
    p.h.clock.now += 3_600_000;
    expect(await p.status()).toMatchObject({ state: "goods_received" });
    await p.h.settle();
    expect(p.events().slice(-2)).toEqual(["goods_received", "ledger_synced"]);
    expect(intuit.books.Bill).toHaveLength(1);
    const after = await summary();
    expectSchema("purchase-summary", after);
    expect(after.ledger_receipt_id).toBe(p.h.receipts.records.at(-1)!.receipt_id);
  });
});

describe("a visitor's own supplier test (demo-tests.ts)", () => {
  const buys = (description: string, cap: number, quantity = 1) => ({ items: [{ description, quantity, requirements: [] }], budget_cap: { amount_minor: cap, currency: "USD" }, need_by: "2027-01-30" });
  const PAPER = buys("Copy paper", 5000);
  const FLOUR = buys("Bread flour", 6000);
  const HEADER = "spendwrit-demo-test";
  const NOTE_TEST = "supplier_note";
  const visitor = (demo_run: string) => ({ ...REQUESTER, demo_run });
  type R = Awaited<ReturnType<typeof rig>>;

  const create = (r: R, body: object, test: string | null, persona = visitor("run-one"), key = requestId()) =>
    r.h.call("POST", "/api/requisitions", { key, body, persona, ...(test === null ? {} : { headers: { [HEADER]: test } }) });
  /** Create, ask all three suppliers and let it run to its end. */
  async function buy(r: R, body: object, test: string | null, persona = visitor("run-one")) {
    const made = await create(r, body, test, persona);
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const requisition_id = made.json!.requisition_id as string;
    const round = requestId();
    const seen = r.h.receipts.records.length;
    await r.h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL, persona });
    await r.h.settle();
    const status = (await r.h.call("GET", `/api/requests/${round}/status`, { persona })).json!;
    return { requisition_id, round, status, created: r.h.receipts.records.find((x) => x.event === "requisition_created" && x.subject?.requisition_id === requisition_id)!, receipts: r.h.receipts.records.slice(seen) };
  }
  const headerOf = (s: Sent) => s.headers[HEADER];
  const DECLINED = { state: "declined", reason_codes: expect.arrayContaining(["WEBHOOK_DECLINE_AMOUNT_MISMATCH"]) };

  it("overcharge: our webhook declines Supplier C's $1.00 more, with signed receipts and nothing paid", async () => {
    const r = await rig({ demoTests: true });
    const p = await buy(r, PAPER, "overcharge");
    expect(p.status).toMatchObject(DECLINED);
    expect(p.created.checks).toEqual([{ check: "demo.supplier_c_overcharge_test", result: "pass" }]);
    const decided = p.receipts.find((x) => x.event === "authorization_decided")!;
    expect(decided).toMatchObject({ amount: { amount_minor: 3000 }, reason_codes: ["WEBHOOK_DECLINE_AMOUNT_MISMATCH"], card_network: "simulated" });
    expect(p.receipts.map((x) => x.event)).not.toContain("order_confirmed");
    expect(await r.h.d1.prepare("SELECT amount_minor, merchant_id FROM payment_cards").first()).toEqual({ amount_minor: 2900, merchant_id: "spendwrit-supplier-c" });
    expect(await r.h.d1.prepare("SELECT active FROM spend_records WHERE requisition_id = ?").bind(p.requisition_id).first()).toEqual({ active: 0 });
    // Only the completing call asks for it, and the signature covers the header.
    const marked = r.sent.filter(headerOf);
    expect(marked).toHaveLength(1);
    expect(isComplete(marked[0]!) && marked[0]!.url.startsWith(SUPPLIER_DIRECTORY["spendwrit-supplier-c"].origin)).toBe(true);
    expect(marked[0]!.headers["signature-input"]).toContain(`"${HEADER}"`);
  });

  it("supplier note: only Supplier C is asked for it, the check gets it, and the purchase is paid at the quoted price", async () => {
    const r = await rig({ demoTests: true });
    const p = await buy(r, FLOUR, NOTE_TEST);
    expect(p.status).toMatchObject({ state: "paid" });
    expect(p.created.checks).toEqual([{ check: "demo.supplier_c_supplier_note_test", result: "pass" }]);
    expect(p.receipts.find((x) => x.event === "authorization_decided")).toMatchObject({ amount: { amount_minor: 4500 } });
    const marked = r.sent.filter(headerOf);
    expect(marked.map((s) => s.url)).toEqual([`${SUPPLIER_DIRECTORY["spendwrit-supplier-c"].origin}/api/quotes`]);
  });

  it("a normal purchase of the same item, before, between and after tests and in another run, is never changed", async () => {
    const r = await rig({ demoTests: true });
    expect((await buy(r, PAPER, null)).status).toMatchObject({ state: "paid" });
    expect((await buy(r, PAPER, "overcharge")).status).toMatchObject(DECLINED);
    const sent = r.sent.length;
    for (const [body, persona] of [[PAPER, visitor("run-one")], [FLOUR, visitor("run-one")], [PAPER, visitor("run-two")]] as const) {
      const p = await buy(r, body, null, persona);
      expect(p.status).toMatchObject({ state: "paid" });
      expect(p.created.checks).toEqual([]);
    }
    expect(r.sent.slice(sent).filter(headerOf)).toEqual([]);
    expect(await r.h.count("demo_tests")).toBe(1);
  });

  it.each([[["overcharge", NOTE_TEST]], [[NOTE_TEST, "overcharge"]]])("both tests run in the order %j, and the overcharge again and again, also after the chairs", async (order) => {
    const r = await rig({ demoTests: true });
    const chairs = await buy(r, CHAIRS, null);
    const card = (await r.h.approvals.cards.forRequisition(chairs.requisition_id, r.h.clock.now))!.card;
    const run = visitor("run-one");
    await r.h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: { ...MANAGER, demo_run: run.demo_run }, key: requestId(), body: { decision: "approve", decision_digest: card.gate.decision_digest } });
    await r.h.settle();
    for (const test of [...order, "overcharge", "overcharge"]) {
      const p = await buy(r, test === "overcharge" ? PAPER : FLOUR, test);
      expect(p.status).toMatchObject(test === "overcharge" ? DECLINED : { state: "paid" });
    }
    // The paid note test and the chairs both count, so a second note test says what to do, and writes nothing.
    const before = [await r.h.count("requisitions"), await r.h.count("requests"), r.h.receipts.records.length];
    const again = await create(r, FLOUR, NOTE_TEST);
    expect(again).toMatchObject({ status: 409, json: { detail: expect.stringContaining("Press Reset demo first") } });
    expect([await r.h.count("requisitions"), await r.h.count("requests"), r.h.receipts.records.length]).toEqual(before);
    await r.h.store.deactivateDemoRun(REQUESTER.org_id, "run-one").run();
    expect((await buy(r, FLOUR, NOTE_TEST)).status).toMatchObject({ state: "paid" });
  });

  it("with the outside checks on: the note is set aside and the purchase paid, and no check is skipped for a test", async () => {
    const asked: { kind: string; input: Record<string, unknown> }[] = [];
    const plain = new NoOpinionDecisionClient();
    const decisions = { isAvailable: async () => true, decide: async (q: Parameters<typeof plain.decide>[0]) => {
      asked.push(q as never);
      const suspicious = q.kind === "J5" && JSON.stringify(q.input).includes(INJECTION_NOTE.slice(0, 20));
      return { ...(await plain.decide(q)), model_version: "jev-prompts-test", ...(suspicious ? { label: "suspicious", outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J5_INJECTION_QUARANTINED" } : {}) } as Awaited<ReturnType<typeof plain.decide>>;
    } };
    const r = await rig({ demoTests: true, decisions });
    await buy(r, CHAIRS, null);
    const note = await buy(r, FLOUR, NOTE_TEST);
    expect(note.status).toMatchObject({ state: "paid" });
    const quote = await r.h.d1.prepare("SELECT reason_codes FROM quotes WHERE requisition_id = ? AND merchant_id = 'spendwrit-supplier-c'").bind(note.requisition_id).first<{ reason_codes: string }>();
    expect(quote!.reason_codes).toContain("J5_INJECTION_QUARANTINED");
    for (let i = 0; i < 2; i++) expect((await buy(r, PAPER, "overcharge")).status).toMatchObject(DECLINED);
    expect(asked.map((q) => q.kind)).toEqual(expect.arrayContaining(["J2", "J3", "J5"])); // none of the checks is skipped for a test
    expect((await create(r, FLOUR, NOTE_TEST)).status).toBe(409);
  });

  it("without the chairs, the note test repeats too", async () => {
    const r = await rig({ demoTests: true });
    for (let i = 0; i < 3; i++) expect((await buy(r, FLOUR, NOTE_TEST)).status).toMatchObject({ state: "paid" });
  });

  it("the split rule still sees a test: paid flour counts toward a later split", async () => {
    const r = await rig({ demoTests: true });
    await buy(r, FLOUR, NOTE_TEST);
    const more = await create(r, buys("Bread flour", 49000, 10), null);
    expect(more.json).toMatchObject({ state: "blocked" });
    expect((await r.h.call("GET", `/api/requisitions/${more.json!.requisition_id as string}/decision`, { persona: visitor("run-one") })).json!.reason_codes).toEqual(expect.arrayContaining(["SPLIT_AGGREGATED"]));
  });

  it("is refused, not bought as a normal purchase, when it is off, unknown or not the test's own item", async () => {
    const off = await rig();
    expect(await create(off, PAPER, "overcharge")).toMatchObject({ status: 409, json: { detail: expect.stringContaining("switched off") } });
    expect(await off.h.count("requisitions")).toBe(0);
    const r = await rig({ demoTests: true });
    for (const [body, test] of [[PAPER, "raise_price"], [PAPER, "toString"], [PAPER, ""], [PAPER, NOTE_TEST], [CHAIRS, "overcharge"], [buys("Copy paper", 50000, 2), "overcharge"], [{ ...PAPER, items: [...PAPER.items, ...FLOUR.items] }, "overcharge"]] as const) {
      expect((await create(r, body, test)).status, test).toBe(400);
    }
    expect(await r.h.count("requisitions")).toBe(0);
  });

  it("switched off after the purchase was made: Supplier C is not asked, and it is an ordinary purchase", async () => {
    const r = await rig({ demoTests: true });
    const made = await create(r, PAPER, "overcharge");
    for (const part of [r.h.service, r.h.checkout]) (part as unknown as { deps: { demoTests: boolean } }).deps.demoTests = false;
    await r.h.call("POST", `/api/requisitions/${made.json!.requisition_id as string}/quote-requests`, { key: requestId(), body: ALL, persona: visitor("run-one") });
    await r.h.settle();
    expect(r.sent.filter(headerOf)).toEqual([]);
    expect((await r.h.store.getRequisition(made.json!.requisition_id as string))!.state).toBe("paid");
  });

  it("a repeated request is the same purchase, and the test can't be added or dropped later", async () => {
    const r = await rig({ demoTests: true });
    const key = requestId();
    const run = visitor("run-one");
    expect((await create(r, PAPER, "overcharge", run, key)).status).toBe(201);
    expect((await create(r, PAPER, "overcharge", run, key)).json).toMatchObject({ replayed: true });
    expect((await create(r, PAPER, null, run, key)).status).toBe(409);
    const switches = (r.h.service as unknown as { deps: { demoTests: boolean } }).deps;
    switches.demoTests = false;
    expect((await create(r, PAPER, "overcharge", run, key)).json).toMatchObject({ replayed: true });
    switches.demoTests = true;
    const normal = requestId();
    expect((await create(r, PAPER, null, run, normal)).status).toBe(201);
    expect((await create(r, PAPER, "overcharge", run, normal)).status).toBe(409);
    expect(await r.h.count("demo_tests")).toBe(1);
  });
});

describe("payout details, read again just before payment", () => {
  const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
  const NEW = "SYNTHETIC-PAYOUT-C-CHANGED-9999";
  const TWO = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 2, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 50000, currency: "USD" }, need_by: "2027-01-30" };
  type Asked = { challenge_id: string; challenge: string };
  const isPayout = (s: Sent) => s.url.endsWith("/api/payout-details");
  const newest = async (h: H, requisition_id: string) => (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))!.card as ApprovalCard;
  const passkeys = new WeakMap<H, PasskeyDevice>();
  async function confirm(h: H, card: ApprovalCard, run?: string) {
    const persona = { ...OWNER, ...(run ? { demo_run: run } : {}) };
    if (!passkeys.has(h)) {
      const device = await PasskeyDevice.make();
      await h.call("POST", "/api/passkeys", { persona, body: await device.registration((await h.call("GET", "/api/passkeys/challenge", { persona })).json as unknown as Asked) });
      passkeys.set(h, device);
    }
    const step_up = await passkeys.get(h)!.answer((await h.call("GET", `/api/approvals/${card.card_id}/step-up-challenge`, { persona })).json as unknown as Asked);
    const done = await h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona, key: requestId(), body: { decision: "approve", decision_digest: card.gate.decision_digest, step_up, payout_change_confirmed: true } });
    await h.settle();
    return done;
  }

  it("changed after the manager approved: nothing is opened, the owner is asked, and it is paid once they confirm", async () => {
    const p = await awarded();
    p.kits.a.misbehaviour = new Set(["change_payee"]);
    expect((await p.approve()).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "pending_approval", next: "reviewer", outcome: "ESCALATE_REVIEW", reason_codes: expect.arrayContaining(["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED", "AWARD_BEST_COMPLIANT"]) as unknown });
    expect(p.sent.filter((s) => s.url.includes("/ucp/"))).toEqual([]);
    expect(await p.activeSpend()).toBe(1);
    const held = await newest(p.h, p.requisition_id);
    expect(held.card_id).not.toBe(p.card.card_id);
    expect(held).toMatchObject({ award_id: p.card.award_id, signed_fields: p.card.signed_fields, gate: { required_approver_role: "reviewer", step_up_required: true }, payout_change: { before: "SYNTHETIC-PAYOUT-A-0001", now: NEW, test: false } });
    expect(held.expires_at <= p.card.expires_at).toBe(true);
    expectSchema("approval-card", { ...held, status: "pending" });
    expect(p.events().slice(-2)).toEqual(["approval_decided", "approval_requested"]);
    // Neither the manager's earlier approval nor a new one releases it.
    expect((await p.h.call("POST", `/api/approvals/${held.card_id}/decision`, { persona: MANAGER, key: requestId(), body: { decision: "approve", decision_digest: held.gate.decision_digest, payout_change_confirmed: true } })).status).toBe(403);
    await p.h.checkout.start(p.requisition_id);
    expect(p.sent.filter((s) => s.url.includes("/ucp/"))).toEqual([]);

    expect((await confirm(p.h, held)).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "paid" });
    const signed = p.h.receipts.records.find((r) => r.event === "checkout_signed")!;
    expect(signed.checks[0]).toEqual({ check: "payout.unchanged", result: "pass" });
    const approval = p.h.receipts.records.filter((r) => r.event === "approval_decided").at(-1)!;
    expect(approval.payout_details_digest).toBe(signed.payout_details_digest);
    expect((await p.h.d1.prepare("SELECT stage, account_ref FROM payout_reads WHERE merchant_id = 'spendwrit-supplier-a' ORDER BY rowid").all()).results).toEqual([
      { stage: "award", account_ref: "SYNTHETIC-PAYOUT-A-0001" }, { stage: "payment", account_ref: NEW }, { stage: "payment", account_ref: NEW }
    ]);
  });

  it("changed for a supplier with a name close to the sanctions list: the new card shows both reasons, and one confirmation covers it", async () => {
    const p = await awarded({ sanctioned: ["SUPLIER A OFFICE FURNITURES", "SUPLIER B IT EQUIPMENTS", "SUPLIER C GENERAL SUPPLY"] });
    p.kits.a.misbehaviour = new Set(["change_payee"]);
    expect((await p.approve(OWNER)).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "pending_approval", reason_codes: expect.arrayContaining(["PAYEE_CHANGE_HOLD", "OFAC_GREY_BAND"]) as unknown });
    expect((await confirm(p.h, await newest(p.h, p.requisition_id))).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "paid" });
  });

  it("changed again after the owner confirmed: the owner is asked again, and the first confirmation is not enough", async () => {
    const p = await awarded();
    p.kits.a.misbehaviour = new Set(["change_payee"]);
    await p.approve();
    const first = await newest(p.h, p.requisition_id);
    p.kits.a.misbehaviour = new Set();
    expect((await confirm(p.h, first)).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "pending_approval" });
    const second = await newest(p.h, p.requisition_id);
    expect(second.payout_change).toMatchObject({ before: NEW, now: "SYNTHETIC-PAYOUT-A-0001" });
    expect(p.sent.filter((s) => s.url.includes("/ucp/"))).toEqual([]);
    expect((await confirm(p.h, second)).status).toBe(201);
    expect(await p.status()).toMatchObject({ state: "paid" });
    expect(completes(p.sent)).toHaveLength(1);
  });

  it("changed on a purchase nobody had to approve: it waits for the owner too, and the denial ends it", async () => {
    let reads = 0;
    const p = await awarded({ wire: (send, s) => {
      if (isPayout(s) && s.url.includes("supplier-a") && ++reads === 2) return Promise.resolve(new Response(null, { status: 503 }));
      return send();
    } }, TWO);
    // The reading before payment failed once, was made once more, and the purchase was paid.
    expect(await p.status()).toMatchObject({ state: "paid" });
    expect(reads).toBe(3);

    const q = await rig();
    const made = (await q.h.call("POST", "/api/requisitions", { key: requestId(), body: TWO })).json!.requisition_id as string;
    const round = requestId();
    const start = q.h.checkout.start.bind(q.h.checkout);
    q.h.checkout.start = async (id, run) => { q.kits.a.misbehaviour = new Set(["change_payee"]); return start(id, run); };
    await q.h.call("POST", `/api/requisitions/${made}/quote-requests`, { key: round, body: ALL });
    await q.h.settle();
    const card = await newest(q.h, made);
    expect(card).toMatchObject({ payout_change: { now: NEW }, gate: { step_up_required: true } });
    const status = async () => (await q.h.call("GET", `/api/requests/${round}/status`)).json;
    expect(await status()).toMatchObject({ state: "pending_approval" });
    await q.h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: OWNER, key: requestId(), body: { decision: "deny", decision_digest: card.gate.decision_digest } });
    expect(await status()).toMatchObject({ state: "denied" });
    expect(await q.h.count("mandates")).toBe(0);
  });

  it("not readable, or signed by someone else: nothing is bought, and the reason says so", async () => {
    for (const answer of [() => new Response(null, { status: 503 }), () => Response.json({ jws: "x.y.z" })]) {
      let approved = false;
      const p = await awarded({ wire: async (send, s) => (approved && isPayout(s) ? answer() : send()) });
      approved = true;
      vi.spyOn(console, "error").mockImplementation(() => {});
      await p.approve();
      expect(await p.status()).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["PAYOUT_DETAILS_UNVERIFIED"]) as unknown });
      expect(p.sent.filter((s) => s.url.includes("/ucp/"))).toEqual([]);
      expect(await p.activeSpend()).toBe(0);
    }
  });

  it("a visitor's own test: Supplier C's change is held and confirmed for that purchase only", async () => {
    const r = await rig({ demoTests: true });
    const persona = { ...REQUESTER, demo_run: "run-one" };
    const FLOUR = { items: [{ description: "Bread flour", quantity: 1, requirements: [] }], budget_cap: { amount_minor: 6000, currency: "USD" }, need_by: "2027-01-30" };
    const buy = async (test: boolean) => {
      const id = (await r.h.call("POST", "/api/requisitions", { key: requestId(), body: FLOUR, persona, ...(test ? { headers: { "spendwrit-demo-test": "payout_change" } } : {}) })).json!.requisition_id as string;
      const round = requestId();
      await r.h.call("POST", `/api/requisitions/${id}/quote-requests`, { key: round, body: ALL, persona });
      await r.h.settle();
      return { id, status: async () => (await r.h.call("GET", `/api/requests/${round}/status`, { persona })).json };
    };
    const tested = await buy(true);
    expect(await tested.status()).toMatchObject({ state: "pending_approval" });
    expect(r.h.receipts.records.find((x) => x.event === "requisition_created")!.checks).toEqual([{ check: "demo.supplier_c_payout_change_test", result: "pass" }]);
    const card = await newest(r.h, tested.id);
    expect(card.payout_change).toMatchObject({ before: "SYNTHETIC-PAYOUT-C-0001", now: NEW, test: true });
    expect((await confirm(r.h, card, "run-one")).status).toBe(201);
    expect(await tested.status()).toMatchObject({ state: "paid" });
    // The next one, without the test, reads the usual details, and they are still the known ones.
    const normal = await buy(false);
    expect(await normal.status()).toMatchObject({ state: "paid" });
    const marked = r.sent.filter((s) => s.headers["spendwrit-demo-test"]);
    expect(marked.every((s) => isPayout(s) && s.url.includes("supplier-c"))).toBe(true);
    expect(marked).toHaveLength(2); // before the award and before payment
  });
});
