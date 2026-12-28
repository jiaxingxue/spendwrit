/** QuickBooks: who can connect, that tokens stay secret, and that a paid purchase is entered once. Synthetic data only. */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS, MAX_SYNCS_PER_DAY, MAX_SYNCS_PER_RUN, QuickBooks, quickBooksConfigFrom, RETRY_AFTER_MS } from "../src/quickbooks.js";
import type { ReceiptId } from "@spendwrit/contracts";
import { CHAIRS, harness, REQUESTER, requestId } from "./harness.js";
import { fakeIntuit, REALM, refusal, type QboCall } from "./quickbooks-support.js";

const BUYER = "https://spendwrit-buyer.pages.dev";
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function rig(answer?: Parameters<typeof fakeIntuit>[0]) {
  const intuit = fakeIntuit(answer);
  const h = harness({ quickbooks: intuit });
  const get = (path: string, cookie = "") => h.app.fetch(new Request(`${BUYER}${path}`, { headers: { cookie } }), h.schedule);
  /** Start, and come back from Intuit; `change` alters what the browser brings. */
  const connect = async (change: { query?: Record<string, string>; cookie?: string } = {}) => {
    const start = await get("/admin/qbo/connect");
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    return get(`/admin/qbo/callback?${new URLSearchParams({ code: "synthetic-code", realmId: REALM, state, ...change.query })}`, change.cookie ?? cookie);
  };
  const connection = () => h.d1.prepare("SELECT * FROM qbo_connection").first<Record<string, string | number>>();
  const row = (id: string) => h.d1.prepare("SELECT * FROM qbo_syncs WHERE requisition_id = ?").bind(id).first<Record<string, string | number | null>>();
  /** An awarded purchase, marked paid with its signed receipt, as the checkout leaves it. */
  const paid = async (persona = REQUESTER) => {
    const requisition_id = (await h.call("POST", "/api/requisitions", { persona, key: requestId(), body: CHAIRS })).json!.requisition_id as string;
    const round = requestId();
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { persona, key: round, body: ALL });
    await h.settle();
    await h.d1.prepare("UPDATE requisitions SET state = 'paid' WHERE requisition_id = ?").bind(requisition_id).run();
    await h.d1.prepare("UPDATE requests SET state = 'paid' WHERE request_id = ?").bind(round).run();
    const scope = { org_id: persona.org_id, demo_run: persona.demo_run ?? "default" };
    const versions = (await h.store.latestDecision(requisition_id))!.versions;
    await h.receipts.append(scope, { receipt_id: `rcpt_paid${requisition_id.slice(-4)}` as ReceiptId, request_id: round, event: "order_confirmed", actor: { actor_id: "svc_authority", role: "system" }, subject: { requisition_id }, amount: { amount_minor: 478080, currency: "USD" }, checks: [], versions, recorded_at: "2027-01-13T17:00:05Z", synthetic: true });
    return { requisition_id, round };
  };
  const synced = () => h.receipts.records.filter((r) => r.event === "ledger_synced");
  return { h, intuit, get, connect, connection, row, paid, synced, qbo: h.quickbooks! };
}
const quiet = () => [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})] as const;
const on = (path: string, response: () => Response, times = Infinity) => (c: QboCall) => (c.path === path && times-- > 0 ? response() : null);

afterEach(() => vi.restoreAllMocks());

describe("connecting", () => {
  it("sends the browser to Intuit for accounting only, and stores the tokens encrypted", async () => {
    const r = rig();
    const start = await r.get("/admin/qbo/connect");
    expect(start.status).toBe(302);
    const to = new URL(start.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://appcenter.intuit.com/connect/oauth2");
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ client_id: "synthetic-client-id", response_type: "code", scope: "com.intuit.quickbooks.accounting", redirect_uri: `${BUYER}/admin/qbo/callback` });
    expect(start.headers.get("set-cookie")).toMatch(/^__Host-spendwrit_qbo_state=[\w-]{43}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);

    const back = await r.connect();
    expect(back.status).toBe(200);
    expect(back.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await back.text()).not.toMatch(/access-|refresh-|synthetic-c/);
    expect(new URLSearchParams(r.intuit.calls[0]!.raw).get("redirect_uri")).toBe(`${BUYER}/admin/qbo/callback`);
    expect(JSON.stringify(await r.connection())).not.toMatch(/access-1|refresh-1/);
  });

  it("refuses a sign-in this browser did not start, one that was not approved, and another company", async () => {
    const r = rig();
    const statuses = [await r.connect({ cookie: "" }), await r.connect({ query: { state: "A".repeat(43) } }), await r.connect({ query: { code: "" } }), await r.connect({ query: { realmId: "1234567890" } })].map((x) => x.status);
    expect(statuses).toEqual([400, 400, 400, 403]);
    expect(r.intuit.calls).toHaveLength(0);
    expect(await r.connection()).toBeNull();
  });

  it("a visitor who edits the company ID in the address can't put their own tokens in place of ours", async () => {
    let theirs = false;
    const r = rig((c) => (theirs && c.path.startsWith("companyinfo/") ? Response.json({ fault: { error: [{ code: "3100" }] } }, { status: 403 }) : null));
    await r.connect();
    const before = await r.connection();
    theirs = true;
    quiet();
    expect((await r.connect()).status).toBe(502);
    expect(await r.connection()).toEqual(before);
  });

  it("is off without all four settings and outside production, and then the pages don't exist", async () => {
    const env = { DEPLOYMENT: "production", QBO_CLIENT_ID: "synthetic-client-id", QBO_CLIENT_SECRET: "synthetic-client-secret", QBO_TOKEN_KEY: "A".repeat(43), QBO_REALM_ID: REALM };
    expect(quickBooksConfigFrom(env)).toMatchObject({ realm: REALM });
    for (const DEPLOYMENT of ["preview", "local"]) expect(quickBooksConfigFrom({ ...env, DEPLOYMENT })).toBeNull();
    const [error] = quiet();
    for (const name of ["QBO_CLIENT_ID", "QBO_CLIENT_SECRET", "QBO_TOKEN_KEY", "QBO_REALM_ID"]) expect(quickBooksConfigFrom({ ...env, [name]: undefined })).toBeNull();
    expect(JSON.stringify(error.mock.calls)).not.toContain("synthetic-client");
    const h = harness();
    expect((await h.app.fetch(new Request(`${BUYER}/admin/qbo/connect`), h.schedule)).status).toBe(404);
  });

  it("wrangler.toml names the sandbox company for production, and a preview has none", () => {
    const [production, preview] = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").split("[env.preview]");
    expect(/^QBO_REALM_ID = "([^"]*)"$/m.exec(production!)?.[1]).toMatch(/^[0-9]{16}$/);
    expect(preview).not.toMatch(/^QBO_/m);
  });
});

describe("a paid purchase", () => {
  it("gets a vendor, an order, a bill linked to it and the signed receipt, then one signed ledger receipt", async () => {
    const r = rig();
    await r.connect();
    const { requisition_id, round } = await r.paid();
    await r.qbo.sync(requisition_id);
    const { Vendor, Account, PurchaseOrder, Bill, Attachable } = r.intuit.books;
    expect(Vendor).toMatchObject([{ DisplayName: "Supplier A Office Furniture (synthetic)" }]);
    expect(Account![1]).toMatchObject({ Name: "Office Furniture and Equipment", AccountType: "Expense" });
    const [order, bill] = [PurchaseOrder![0]!, Bill![0]!];
    for (const e of [order, bill]) {
      expect(e).toMatchObject({ VendorRef: { value: Vendor![0]!.Id }, APAccountRef: { value: "33" }, DocNumber: requisition_id, TxnDate: "2027-01-13", Line: expect.arrayContaining([expect.objectContaining({ Amount: 4780.8, AccountBasedExpenseLineDetail: { AccountRef: { value: Account![1]!.Id } } })]) });
      expect(e.PrivateNote).toContain("synthetic");
    }
    expect(bill).toMatchObject({ LinkedTxn: [{ TxnId: order.Id, TxnType: "PurchaseOrder" }], Line: expect.arrayContaining([expect.objectContaining({ LinkedTxn: [{ TxnId: order.Id, TxnType: "PurchaseOrder", TxnLineId: "1" }] })]) });

    const paid = r.h.receipts.records.find((x) => x.event === "order_confirmed")!;
    expect(JSON.parse(await (Attachable![0]!.file as File).text())).toEqual(paid);
    const upload = r.intuit.calls.find((c) => c.path === "upload")!;
    expect(JSON.parse(await (upload.form!.get("file_metadata_01") as File).text())).toMatchObject({ AttachableRef: [{ EntityRef: { type: "Bill", value: bill.Id } }], ContentType: "text/plain" });

    expect(r.synced()).toMatchObject([{ request_id: round, subject: { requisition_id, ledger_ref: `qbo_bill_${bill.Id}` }, amount: { amount_minor: 478080 }, checks: [{ check: "ledger.purchase_order", result: "pass" }, { check: "ledger.bill", result: "pass" }, { check: "ledger.receipt_attached", result: "pass" }] }]);
    // The ID that created the purchase opens its receipts, so it never leaves.
    const creating = (await r.h.store.getRequisition(requisition_id))!.requisition.request_id;
    expect(JSON.stringify([r.intuit.books, r.intuit.calls.map((c) => [c.raw, String(c.query)])])).not.toContain(creating);
  });

  it("is entered once, however often and however many at a time ask", async () => {
    const r = rig();
    await r.connect();
    const { requisition_id, round } = await r.paid();
    await Promise.all([1, 2, 3].map(() => r.qbo.sync(requisition_id)));
    await r.h.call("GET", `/api/requests/${round}/status`);
    await r.h.settle();
    expect(r.intuit.creates()).toEqual(["vendor", "account", "purchaseorder", "bill"]);
    expect(r.synced()).toHaveLength(1);
  });

  it("reuses the vendor and the account the company already has", async () => {
    const r = rig();
    await r.connect();
    for (let i = 0; i < 2; i++) await r.qbo.sync((await r.paid({ ...REQUESTER, demo_run: `run${i}` })).requisition_id);
    expect(r.intuit.books.Vendor).toHaveLength(1);
    expect(r.intuit.books.Bill).toHaveLength(2);
    expect(r.synced()).toHaveLength(2);
  });

  it("an answer that got lost is asked for again, and nothing is entered twice", async () => {
    let lost = 1;
    const r = rig();
    const send = r.intuit.fetch;
    const flaky = new QuickBooks({ config: r.intuit.config, store: r.h.store, receipts: r.h.receipts, ids: { next: (p) => `${p}_flaky0001` }, now: () => r.h.clock.now, origin: BUYER, fetch: async (url, init) => {
      const response = await send(url, init);
      if (url.includes("/bill?") && lost-- > 0) throw new Error("connection reset");
      return response;
    } });
    await r.connect();
    const { requisition_id } = await r.paid();
    quiet();
    await flaky.sync(requisition_id);
    expect(await r.row(requisition_id)).toMatchObject({ state: "pending", attempts: 1 });
    expect(r.synced()).toHaveLength(0);
    await flaky.sync(requisition_id); // too soon
    expect(r.intuit.calls.filter((c) => c.path === "bill")).toHaveLength(1);
    r.h.clock.now += RETRY_AFTER_MS + 1;
    await flaky.sync(requisition_id);
    expect(r.intuit.books.PurchaseOrder).toHaveLength(1);
    expect(r.intuit.books.Bill).toHaveLength(1);
    expect(r.synced()).toHaveLength(1);
  });

  it("a refused link leaves a bill on its own; a refused attachment is recorded as failed, once", async () => {
    const r = rig((c) => (c.path === "upload" || (c.path === "bill" && c.body!.LinkedTxn) ? refusal() : null));
    await r.connect();
    const { requisition_id } = await r.paid();
    quiet();
    await r.qbo.sync(requisition_id);
    expect(r.intuit.books.Bill).toHaveLength(1);
    expect(r.synced()[0]!.checks).toContainEqual({ check: "ledger.receipt_attached", result: "fail" });
    expect(r.intuit.calls.filter((c) => c.path === "upload")).toHaveLength(1);
  });

  it("an unlinked bill whose answer got lost is not followed by a linked one", async () => {
    let refuse = true;
    let lost = true;
    const r = rig((c) => (c.path === "bill" && c.body!.LinkedTxn && refuse ? refusal() : null));
    const send = r.intuit.fetch;
    r.intuit.fetch = async (url, init) => {
      const response = await send(url, init);
      if (url.includes("-bill2") && lost) {
        lost = refuse = false; // the refusal does not repeat
        throw new Error("connection reset");
      }
      return response;
    };
    const qbo = new QuickBooks({ config: r.intuit.config, store: r.h.store, receipts: r.h.receipts, ids: { next: (p) => `${p}_again0001` }, now: () => r.h.clock.now, origin: BUYER, fetch: r.intuit.fetch });
    await r.connect();
    const { requisition_id } = await r.paid();
    quiet();
    await qbo.sync(requisition_id);
    r.h.clock.now += RETRY_AFTER_MS + 1;
    await qbo.sync(requisition_id);
    expect(r.intuit.books.Bill).toHaveLength(1);
    expect(r.synced()).toHaveLength(1);
  });

  it("an attachment with no clear answer is recorded as not known, not as failed", async () => {
    const r = rig(on("upload", () => new Response("", { status: 504 })));
    await r.connect();
    const { requisition_id } = await r.paid();
    quiet();
    await r.qbo.sync(requisition_id);
    expect(r.synced()[0]!.checks).toContainEqual({ check: "ledger.receipt_attached", result: "skipped" });
  });

  it("pauses between tries and stops after five; the purchase stays paid and no receipt says otherwise", async () => {
    const r = rig(on("purchaseorder", () => refusal()));
    await r.connect();
    const { requisition_id, round } = await r.paid();
    quiet();
    const read = async () => {
      expect((await r.h.call("GET", `/api/requests/${round}/status`)).json).toMatchObject({ state: "paid" });
      await r.h.settle();
    };
    const tries = () => r.intuit.calls.filter((c) => c.path === "purchaseorder").length;
    for (let i = 0; i < 3; i++) await read();
    expect(tries()).toBe(1);
    for (let i = 0; i < 7; i++) {
      r.h.clock.now += MAX_ATTEMPTS * RETRY_AFTER_MS + 1;
      await read();
    }
    expect(tries()).toBe(MAX_ATTEMPTS);
    expect(await r.row(requisition_id)).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS });
    expect(r.synced()).toHaveLength(0);
  });

  it("does nothing before a connection, for a purchase that isn't paid, or for a reader of another run", async () => {
    const r = rig();
    const { requisition_id } = await r.paid();
    await r.qbo.sync(requisition_id);
    expect(await r.row(requisition_id)).toBeNull();
    await r.connect();
    await r.qbo.sync(requisition_id, "another-run");
    await r.h.d1.prepare("UPDATE requisitions SET state = 'outcome_unknown' WHERE requisition_id = ?").bind(requisition_id).run();
    await r.qbo.sync(requisition_id);
    expect(r.intuit.creates()).toEqual([]);
  });

  it("stops at the limits for one run and for a day", async () => {
    const r = rig();
    await r.connect();
    const fill = async (n: number, run: string) => {
      r.h.d1.db.exec("PRAGMA foreign_keys = OFF");
      for (let i = 0; i < n; i++) await r.h.d1.prepare("INSERT INTO qbo_syncs (requisition_id, org_id, demo_run, state, attempts, lease_until, created_at) VALUES (?, ?, ?, 'done', 1, 0, ?)").bind(`req_${run}${i}`, REQUESTER.org_id, run, r.h.clock.now).run();
    };
    await fill(MAX_SYNCS_PER_RUN, "default");
    const mine = await r.paid();
    await r.qbo.sync(mine.requisition_id);
    expect(await r.row(mine.requisition_id)).toBeNull();
    await fill(MAX_SYNCS_PER_DAY - MAX_SYNCS_PER_RUN, "others");
    const other = await r.paid({ ...REQUESTER, demo_run: "fresh" });
    await r.qbo.sync(other.requisition_id);
    expect(await r.row(other.requisition_id)).toBeNull();
    r.h.clock.now += DAY + 1;
    await r.qbo.sync(other.requisition_id);
    expect(await r.row(other.requisition_id)).toMatchObject({ state: "done" });
  });
});

describe("tokens", () => {
  it("an expired access token is refreshed once for several callers, and the new refresh token is kept", async () => {
    const r = rig();
    await r.connect();
    const ids = [await r.paid({ ...REQUESTER, demo_run: "a" }), await r.paid({ ...REQUESTER, demo_run: "b" })];
    r.h.clock.now += HOUR;
    await Promise.all(ids.map((p) => r.qbo.sync(p.requisition_id)));
    expect(r.synced()).toHaveLength(2);
    const refreshes = () => r.intuit.calls.filter((c) => c.path === "token" && c.raw.includes("grant_type=refresh_token")).length;
    expect(refreshes()).toBe(1);
    r.h.clock.now += HOUR;
    await r.qbo.sync((await r.paid({ ...REQUESTER, demo_run: "c" })).requisition_id);
    expect(refreshes()).toBe(2);
    expect(r.synced()).toHaveLength(3);
  });

  it("an access token that stopped working early is refreshed on the next try", async () => {
    const r = rig();
    await r.connect();
    const { requisition_id } = await r.paid();
    r.intuit.expireAccess();
    quiet();
    await r.qbo.sync(requisition_id);
    expect(r.synced()).toHaveLength(0);
    r.h.clock.now += RETRY_AFTER_MS + 1;
    await r.qbo.sync(requisition_id);
    expect(r.synced()).toHaveLength(1);
  });

  it("a refresh that finishes after someone connected again does not undo it", async () => {
    let meanwhile: (() => Promise<unknown>) | null = null;
    const r = rig(async (c) => {
      if (c.path === "token" && c.raw.includes("grant_type=refresh_token") && meanwhile) {
        const go = meanwhile;
        meanwhile = null;
        await go();
        return Response.json({ access_token: "access-1", refresh_token: "refresh-old-chain", expires_in: 3600 });
      }
      return null;
    });
    await r.connect();
    const { requisition_id } = await r.paid();
    r.h.clock.now += HOUR;
    let connected: unknown;
    meanwhile = async () => {
      await r.connect();
      connected = await r.connection();
    };
    await r.qbo.sync(requisition_id);
    expect(connected).toBeTruthy();
    expect(await r.connection()).toEqual(connected);
  });

  it("nothing secret is logged when Intuit refuses", async () => {
    const r = rig(on("token", () => Response.json({ error: "invalid_grant", error_description: "refresh-1 synthetic-client-secret" }, { status: 400 })));
    const [error] = quiet();
    expect((await r.connect()).status).toBe(502);
    expect(JSON.stringify(error.mock.calls)).toContain("invalid_grant");
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/refresh-1|synthetic-c|Basic|Bearer/);
  });
});
