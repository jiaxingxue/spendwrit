/**
 * QuickBooks Online (Intuit sandbox company only): a vendor, a purchase order, a bill and the signed
 * receipt as an attachment, for each purchase that was paid.
 *
 *   - It runs after "paid" and can't change a purchase. If it fails, the purchase stays paid, the
 *     next status read after a pause tries again, and after five tries it stops.
 *   - Nothing is entered twice. One caller at a time holds a purchase, and every create carries a
 *     `requestid` made from the purchase, for which QuickBooks returns the first answer again. An
 *     upload may not honour that, so the attachment is tried once.
 *   - The signed `ledger_synced` receipt is written only once the bill exists, and names it.
 *   - Any visitor can open the connect page, so the company is pinned (QBO_REALM_ID): the callback
 *     refuses another company, and it stores tokens only after they have opened the pinned one.
 *   - Tokens are stored encrypted, and are never logged or shown.
 *   - Entries are limited, so a script that makes purchases can't flood the company.
 *
 * Off unless all four settings are present, and always off outside production.
 */
import { LEDGER_ACCOUNTS } from "@spendwrit/decisions";
import type { Award, Category, Receipt, ReceiptCheck, ReceiptId } from "@spendwrit/contracts";
import type { D1DatabaseLike } from "./d1.js";
import { base64url, type IdSource } from "./ids.js";
import { addressKey, withinLimit, type RateLimiter } from "./rate-limit.js";
import type { ReceiptLog, ReceiptScope } from "./receipts.js";
import type { Store } from "./store.js";

export const QBO_CONNECT_PATH = "/admin/qbo/connect";
export const QBO_CALLBACK_PATH = "/admin/qbo/callback";
/** Purchases entered in any 24 hours, over every demo run, and in one run. */
export const MAX_SYNCS_PER_DAY = 100;
export const MAX_SYNCS_PER_RUN = 10;
export const MAX_ATTEMPTS = 5;
/** After a failed try, times the number of tries so far. */
export const RETRY_AFTER_MS = 15_000;

const AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
/** The sandbox host, fixed: no setting can point this at a real company. */
const API = "https://sandbox-quickbooks.api.intuit.com/v3/company";
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR_VERSION = "75";
const STATE_COOKIE = "__Host-spendwrit_qbo_state";
const STATE_SECONDS = 600;
const CALL_TIMEOUT_MS = 8000;
/** Longer than a Worker's background work can run, so a held purchase that is this old was abandoned. */
const LEASE_MS = 60_000;
const REFRESH_LEASE_MS = 15_000;
const ACCESS_MARGIN_MS = 120_000;

export interface QuickBooksEnv {
  DEPLOYMENT?: string;
  /** Worker secrets, production only: the Intuit app's Development keys, and 32 random bytes in base64url. */
  QBO_CLIENT_ID?: string;
  QBO_CLIENT_SECRET?: string;
  QBO_TOKEN_KEY?: string;
  /** wrangler [vars]: the sandbox company's ID. */
  QBO_REALM_ID?: string;
}

export interface QuickBooksConfig {
  clientId: string;
  clientSecret: string;
  tokenKey: string;
  realm: string;
}

let warned = false;

/** The settings, or null (QuickBooks is off) unless all four are present and well formed, in production. */
export function quickBooksConfigFrom(env: QuickBooksEnv): QuickBooksConfig | null {
  if (env.DEPLOYMENT !== "production") return null;
  const checks: [keyof QuickBooksEnv, RegExp][] = [["QBO_CLIENT_ID", /^\S{10,}$/], ["QBO_CLIENT_SECRET", /^\S{10,}$/], ["QBO_TOKEN_KEY", /^[A-Za-z0-9_-]{43}$/], ["QBO_REALM_ID", /^[0-9]{6,24}$/]];
  const bad = checks.filter(([name, pattern]) => !pattern.test(env[name] ?? "")).map(([name]) => name);
  if (bad.length === 0) return { clientId: env.QBO_CLIENT_ID!, clientSecret: env.QBO_CLIENT_SECRET!, tokenKey: env.QBO_TOKEN_KEY!, realm: env.QBO_REALM_ID! };
  if (bad.length < checks.length && !warned) {
    warned = true;
    console.error("quickbooks: off; missing or malformed:", bad.join(", "));
  }
  return null;
}

/** QuickBooks said no and did nothing. Anything else that goes wrong is unclear, and is tried again with the same requestid. */
class Refused extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bytes = (text: string) => new TextEncoder().encode(text);
const unbase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** AES-256-GCM, bound to the company and the kind of token. */
class TokenBox {
  readonly #key: Promise<CryptoKey>;
  constructor(key: string, private readonly realm: string) {
    this.#key = crypto.subtle.importKey("raw", unbase64url(key), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  #params(iv: Uint8Array<ArrayBuffer>, kind: string) {
    return { name: "AES-GCM", iv, additionalData: bytes(`spendwrit/qbo/v1|${this.realm}|${kind}`) };
  }
  async seal(kind: "access" | "refresh", token: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt(this.#params(iv, kind), await this.#key, bytes(token)));
    return `v1.${base64url(iv)}.${base64url(sealed)}`;
  }
  async open(kind: "access" | "refresh", sealed: string): Promise<string> {
    const [, iv, data] = sealed.split(".");
    return new TextDecoder().decode(await crypto.subtle.decrypt(this.#params(unbase64url(iv!), kind), await this.#key, unbase64url(data!)));
  }
}

interface Tokens {
  access: string;
  refresh: string;
  expires_at: number;
}

export interface QuickBooksDeps {
  config: QuickBooksConfig;
  store: Store;
  receipts: ReceiptLog;
  ids: IdSource;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** The buyer's production origin: Intuit knows its callback address. */
  origin: string;
  limiter?: RateLimiter | undefined;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
}

/** A supplier's text on one line, without control or direction marks. */
const theirs = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
const quoted = (text: string) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const decimal = (minor: number) => minor / 100;

function page(status: number, title: string, text: string, headers: Record<string, string> = {}): Response {
  // Fixed text only: nothing from the request is ever shown here.
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1><p>${text}</p><p>Sandbox. Synthetic data only.</p></html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...headers }
  });
}
const stateCookie = (value: string, age: number) => `${STATE_COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;

export class QuickBooks {
  readonly #box: TokenBox;
  readonly #db: D1DatabaseLike;

  constructor(private readonly deps: QuickBooksDeps) {
    this.#box = new TokenBox(deps.config.tokenKey, deps.config.realm);
    this.#db = deps.store.db;
  }

  // ---------------------------------------------------------------- connecting, once

  /** GET /admin/qbo/connect: to Intuit's own sign-in, with a state only this browser holds. */
  connect(): Response {
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const to = new URL(AUTHORIZE_URL);
    to.search = new URLSearchParams({ client_id: this.deps.config.clientId, response_type: "code", scope: SCOPE, redirect_uri: this.#redirectUri, state }).toString();
    return new Response(null, { status: 302, headers: { location: to.href, "set-cookie": stateCookie(state, STATE_SECONDS), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  /** GET /admin/qbo/callback: back from Intuit. */
  async callback(request: Request): Promise<Response> {
    const done = { "set-cookie": stateCookie("", 0) };
    const query = new URL(request.url).searchParams;
    const state = query.get("state") ?? "";
    const held = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || held !== state) return page(400, "Not connected", "This sign-in was not started in this browser, or it is too old. Nothing was changed.", done);
    const code = query.get("code");
    if (!code || code.length > 1024) return page(400, "Not connected", "Intuit did not approve the connection. Nothing was changed.", done);
    if (query.get("realmId") !== this.deps.config.realm) return page(403, "Not connected", "That is not the sandbox company this service is set up for. Nothing was changed.", done);
    if (!(await withinLimit("SESSION_LIMITER", this.deps.limiter, addressKey(request)))) return page(429, "Not connected", "Too many tries. Wait a minute, then start again. Nothing was changed.", done);
    try {
      const tokens = await this.#token({ grant_type: "authorization_code", code, redirect_uri: this.#redirectUri });
      // The company ID above is only a claim in the address. The token has to open that company.
      const company = await this.#send("GET", `companyinfo/${this.deps.config.realm}`, tokens.access);
      if (!isRecord(company.CompanyInfo)) throw new Refused("no company information");
      await this.#save(tokens);
    } catch (error) {
      console.error("quickbooks: not connected", (error as Error)?.message);
      return page(502, "Not connected", "The sandbox company could not be opened. Nothing was changed. You can start again.", done);
    }
    return page(200, "QuickBooks is connected", "Paid purchases are now entered in the sandbox company.", done);
  }

  get #redirectUri(): string {
    return `${this.deps.origin}${QBO_CALLBACK_PATH}`;
  }

  async #save(t: Tokens): Promise<void> {
    const at = new Date(this.deps.now()).toISOString();
    await this.#db
      .prepare(
        "INSERT INTO qbo_connection (id, realm_id, access_token, access_expires_at, refresh_token, connected_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET realm_id = excluded.realm_id, access_token = excluded.access_token, access_expires_at = excluded.access_expires_at, refresh_token = excluded.refresh_token, refresh_lease = 0, updated_at = excluded.updated_at"
      )
      .bind(this.deps.config.realm, await this.#box.seal("access", t.access), t.expires_at, await this.#box.seal("refresh", t.refresh), at, at)
      .run();
  }

  #connection() {
    return this.#db.prepare("SELECT access_token, access_expires_at, refresh_token FROM qbo_connection WHERE id = 1 AND realm_id = ?").bind(this.deps.config.realm).first<{ access_token: string; access_expires_at: number; refresh_token: string }>();
  }

  /** A usable access token. One caller refreshes; the others wait for what it stores. */
  async #access(): Promise<string> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let tries = 0; tries < 20; tries++) {
      const row = await this.#connection();
      if (!row) throw new Error("not connected");
      const now = this.deps.now();
      if (row.access_expires_at - ACCESS_MARGIN_MS > now) return this.#box.open("access", row.access_token);
      const claimed = await this.#db.prepare("UPDATE qbo_connection SET refresh_lease = ? WHERE id = 1 AND refresh_lease < ? AND refresh_token = ?").bind(now + REFRESH_LEASE_MS, now, row.refresh_token).run();
      if (claimed.meta.changes === 1) {
        const tokens = await this.#token({ grant_type: "refresh_token", refresh_token: await this.#box.open("refresh", row.refresh_token) }).catch(async (error: unknown) => {
          await this.#db.prepare("UPDATE qbo_connection SET refresh_lease = 0 WHERE id = 1 AND refresh_token = ?").bind(row.refresh_token).run();
          throw error;
        });
        // Not if someone connected again meanwhile: what they brought is newer.
        await this.#db.prepare("UPDATE qbo_connection SET access_token = ?, access_expires_at = ?, refresh_token = ?, refresh_lease = 0, updated_at = ? WHERE id = 1 AND refresh_token = ?").bind(await this.#box.seal("access", tokens.access), tokens.expires_at, await this.#box.seal("refresh", tokens.refresh), new Date(now).toISOString(), row.refresh_token).run();
        return tokens.access;
      }
      await sleep(500);
    }
    throw new Error("another call is still refreshing the token");
  }

  async #token(form: Record<string, string>): Promise<Tokens> {
    const { clientId, clientSecret } = this.deps.config;
    const response = await this.#fetch(TOKEN_URL, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString()
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(answer) || typeof answer.access_token !== "string" || typeof answer.refresh_token !== "string" || typeof answer.expires_in !== "number") {
      // Intuit's error is a short code such as invalid_grant. Nothing else of the answer is logged.
      throw new Error(`Intuit refused the ${form.grant_type}: HTTP ${response.status} ${isRecord(answer) ? String(answer.error ?? "").replace(/[^a-z_]/g, "").slice(0, 40) : ""}`);
    }
    return { access: answer.access_token, refresh: answer.refresh_token, expires_at: this.deps.now() + answer.expires_in * 1000 };
  }

  #fetch(url: string, init: RequestInit): Promise<Response> {
    return (this.deps.fetch ?? ((u, i) => fetch(u, i)))(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  }

  /** One API call in the pinned sandbox company. */
  async #send(method: "GET" | "POST", path: string, access: string, options: { body?: Record<string, unknown> | FormData; query?: Record<string, string> } = {}): Promise<Record<string, unknown>> {
    const url = new URL(`${API}/${this.deps.config.realm}/${path}`);
    url.search = new URLSearchParams({ ...options.query, minorversion: MINOR_VERSION }).toString();
    const { body } = options;
    const response = await this.#fetch(url.href, {
      method,
      headers: { authorization: `Bearer ${access}`, accept: "application/json", ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {})
    });
    const answer: unknown = await response.json().catch(() => null);
    const uploaded = isRecord(answer) && Array.isArray(answer.AttachableResponse) ? (answer.AttachableResponse[0] as unknown) : null;
    const fault = isRecord(uploaded) && uploaded.Fault ? uploaded.Fault : isRecord(answer) ? (answer.Fault ?? answer.fault) : null;
    if (response.ok && isRecord(answer) && !fault) return isRecord(uploaded) ? uploaded : answer;
    const errors = isRecord(fault) ? (fault.Error ?? fault.error) : null;
    const first: unknown = Array.isArray(errors) ? errors[0] : null;
    const detail = `${path.split("/")[0]}: HTTP ${response.status}${isRecord(first) ? ` code ${String(first.code).slice(0, 20)}, ${String(first.Message ?? first.message).slice(0, 120)}` : ""}`;
    if (response.status === 401) await this.#db.prepare("UPDATE qbo_connection SET access_expires_at = 0 WHERE id = 1").run(); // the next try refreshes
    if (response.status === 400 || (response.ok && fault)) throw new Refused(detail);
    throw new Error(detail);
  }

  // ---------------------------------------------------------------- entering a paid purchase

  /** Enter a paid purchase, once. Never throws. With `only_run`, only for a purchase of that demo run. */
  async sync(requisition_id: string, only_run?: string): Promise<void> {
    try {
      if (!(await this.#connection())) return;
      const found = await this.deps.store.getRequisition(requisition_id);
      const award = (await this.deps.store.getAward(requisition_id)) as Award | null;
      if (found?.state !== "paid" || !award) return;
      const scope: ReceiptScope = { org_id: found.requisition.org_id, demo_run: await this.deps.store.demoRunOf(requisition_id) };
      if (only_run !== undefined && only_run !== scope.demo_run) return;
      if (!(await this.#claim(requisition_id, scope))) return;
      try {
        await this.#enter(requisition_id, award, scope);
      } catch (error) {
        console.error("quickbooks: purchase not entered yet", (error as Error)?.message);
        await this.#db.prepare(`UPDATE qbo_syncs SET lease_until = ? + attempts * ${RETRY_AFTER_MS}, state = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'failed' ELSE state END WHERE requisition_id = ? AND state = 'pending'`).bind(this.deps.now(), requisition_id).run();
      }
    } catch (error) {
      console.error("quickbooks: sync stopped", (error as Error)?.message);
    }
  }

  async #claim(requisition_id: string, scope: ReceiptScope): Promise<boolean> {
    const now = this.deps.now();
    const again = await this.#db.prepare(`UPDATE qbo_syncs SET attempts = attempts + 1, lease_until = ? WHERE requisition_id = ? AND state = 'pending' AND lease_until < ? AND attempts < ${MAX_ATTEMPTS}`).bind(now + LEASE_MS, requisition_id, now).run();
    if (again.meta.changes === 1) return true;
    const first = await this.#db
      .prepare(
        `INSERT INTO qbo_syncs (requisition_id, org_id, demo_run, state, attempts, lease_until, created_at) SELECT ?, ?, ?, 'pending', 1, ?, ?
         WHERE (SELECT COUNT(*) FROM qbo_syncs WHERE created_at > ?) < ${MAX_SYNCS_PER_DAY}
           AND (SELECT COUNT(*) FROM qbo_syncs WHERE org_id = ? AND demo_run = ?) < ${MAX_SYNCS_PER_RUN}
         ON CONFLICT (requisition_id) DO NOTHING`
      )
      .bind(requisition_id, scope.org_id, scope.demo_run, now + LEASE_MS, now, now - 86_400_000, scope.org_id, scope.demo_run)
      .run();
    return first.meta.changes === 1;
  }

  async #enter(requisition_id: string, award: Award, scope: ReceiptScope): Promise<void> {
    const access = await this.#access();
    await this.deps.receipts.flush(scope);
    const paid = await this.#db.prepare("SELECT receipt_json FROM receipts WHERE request_id = ? AND event = 'order_confirmed' AND org_id = ? AND demo_run = ?").bind(award.request_id, scope.org_id, scope.demo_run).first<{ receipt_json: string }>();
    if (!paid) throw new Error("the signed receipt of the paid order is not there yet");
    const receipt = JSON.parse(paid.receipt_json) as Receipt;
    if (award.total.currency !== "USD") throw new Error("only USD is entered");

    const spend = await this.#db.prepare("SELECT category FROM spend_records WHERE requisition_id = ?").bind(requisition_id).first<{ category: Category }>();
    // A colon separates a parent account from its child in QuickBooks, so a name can't hold one.
    const account = LEDGER_ACCOUNTS[spend?.category ?? "other"].replace(/:\s*/g, " - ");
    const [vendor, expense, payable] = await Promise.all([
      this.#named(access, "Vendor", "DisplayName", award.supplier.name, `${requisition_id}-vendor`, {}),
      this.#named(access, "Account", "Name", account, `${requisition_id}-account`, { AccountType: "Expense" }),
      this.#find(access, "Account", "AccountType = 'Accounts Payable'")
    ]);

    const date = receipt.recorded_at.slice(0, 10);
    const entry = {
      VendorRef: { value: vendor },
      ...(payable ? { APAccountRef: { value: payable } } : {}),
      DocNumber: requisition_id.slice(0, 21),
      TxnDate: date,
      PrivateNote: `SpendWrit sandbox, synthetic data. Paid by card on the simulated card network. Signed receipt ${receipt.receipt_id}, hash ${receipt.hash}.`
    };
    const detail = { DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: expense } } };
    const itemised = award.lines.map((l) => ({ Amount: decimal(l.quantity * l.unit_amount.amount_minor), Description: `${l.quantity} x ${theirs(l.title)} (${l.sku})`.slice(0, 1000), ...detail }));
    const sum = award.lines.reduce((n, l) => n + l.quantity * l.unit_amount.amount_minor, 0);
    // What was paid is what is entered, whatever the lines add up to.
    const lines = sum === award.total.amount_minor ? itemised : [{ Amount: decimal(award.total.amount_minor), Description: "Order total", ...detail }];

    const order = await this.#create(access, "PurchaseOrder", `${requisition_id}-po`, { ...entry, Line: lines });
    const lineIds = (Array.isArray(order.Line) ? order.Line : []).filter((l): l is Record<string, unknown> => isRecord(l) && l.DetailType === detail.DetailType).map((l) => String(l.Id));
    const link = (TxnLineId?: string) => ({ LinkedTxn: [{ TxnId: order.Id, TxnType: "PurchaseOrder", ...(TxnLineId ? { TxnLineId } : {}) }] });
    // If QuickBooks refuses the link to the order, the bill stands alone. A refusal created nothing.
    // Recorded first, so that a later try can't enter the linked bill as well.
    const alone = () => this.#create(access, "Bill", `${requisition_id}-bill2`, { ...entry, Line: lines });
    const refused = await this.#db.prepare("SELECT bill_unlinked FROM qbo_syncs WHERE requisition_id = ?").bind(requisition_id).first<{ bill_unlinked: number }>();
    const bill = refused?.bill_unlinked ? await alone() : await this.#create(access, "Bill", `${requisition_id}-bill`, { ...entry, ...link(), Line: lines.map((l, i) => ({ ...l, ...(lineIds[i] ? link(lineIds[i]) : {}) })) }).catch(async (error: unknown) => {
      if (!(error instanceof Refused)) throw error;
      await this.#db.prepare("UPDATE qbo_syncs SET bill_unlinked = 1 WHERE requisition_id = ?").bind(requisition_id).run();
      console.warn("quickbooks: the bill was refused with its link to the order; entering it without", error.message);
      return alone();
    });
    await this.#db.prepare("UPDATE qbo_syncs SET purchase_order_id = ?, bill_id = ? WHERE requisition_id = ?").bind(order.Id, bill.Id, requisition_id).run();

    const attached = await this.#attach(access, requisition_id, bill.Id, receipt);
    const at = new Date(this.deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const pass = (check: string): ReceiptCheck => ({ check, result: "pass" });
    await this.#db.batch([
      this.deps.receipts.stage(
        scope,
        {
          receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
          request_id: receipt.request_id,
          event: "ledger_synced",
          actor: { actor_id: "svc_authority", role: "system" },
          subject: { requisition_id, award_id: award.award_id, ledger_ref: `qbo_bill_${bill.Id}` },
          amount: { ...award.total },
          checks: [pass("ledger.purchase_order"), pass("ledger.bill"), { check: "ledger.receipt_attached", result: attached }],
          versions: receipt.versions,
          recorded_at: at,
          synthetic: true
        },
        { select: "SELECT 1 FROM qbo_syncs WHERE requisition_id = ? AND state = 'pending'", values: [requisition_id] }
      ),
      this.#db.prepare("UPDATE qbo_syncs SET state = 'done', lease_until = 0 WHERE requisition_id = ? AND state = 'pending'").bind(requisition_id)
    ]);
    await this.deps.receipts.flush(scope);
  }

  /** The signed receipt as a text file on the bill. Tried once; the bill counts without it. "skipped" means we don't know: there was no clear answer. */
  async #attach(access: string, requisition_id: string, bill: string, receipt: Receipt): Promise<ReceiptCheck["result"]> {
    const first = await this.#db.prepare("UPDATE qbo_syncs SET attach_tried = 1 WHERE requisition_id = ? AND attach_tried = 0").bind(requisition_id).run();
    if (first.meta.changes !== 1) return "skipped"; // an earlier try may have attached it
    const FileName = `spendwrit-${receipt.receipt_id}.txt`;
    const ContentType = "text/plain";
    const form = new FormData();
    form.set("file_metadata_01", new File([JSON.stringify({ AttachableRef: [{ EntityRef: { type: "Bill", value: bill } }], FileName, ContentType })], "attachment.json", { type: "application/json" }));
    form.set("file_content_01", new File([JSON.stringify(receipt, null, 2)], FileName, { type: ContentType }));
    try {
      const answer = await this.#send("POST", "upload", access, { body: form });
      const refs = isRecord(answer.Attachable) && Array.isArray(answer.Attachable.AttachableRef) ? (answer.Attachable.AttachableRef as unknown[]) : [];
      return refs.some((r) => isRecord(r) && isRecord(r.EntityRef) && r.EntityRef.value === bill) ? "pass" : "skipped";
    } catch (error) {
      console.error("quickbooks: receipt not attached", (error as Error)?.message);
      return error instanceof Refused ? "fail" : "skipped";
    }
  }

  async #create(access: string, entity: "Vendor" | "Account" | "PurchaseOrder" | "Bill", requestid: string, body: Record<string, unknown>): Promise<Record<string, unknown> & { Id: string }> {
    const made = (await this.#send("POST", entity.toLowerCase(), access, { body, query: { requestid } }))[entity];
    if (!isRecord(made) || typeof made.Id !== "string" || !/^[0-9]{1,40}$/.test(made.Id)) throw new Error(`${entity}: no ID in the answer`);
    return made as Record<string, unknown> & { Id: string };
  }

  async #find(access: string, entity: "Vendor" | "Account", where: string): Promise<string | null> {
    const answer = (await this.#send("GET", "query", access, { query: { query: `select Id from ${entity} where ${where} maxresults 1` } })).QueryResponse;
    const rows = isRecord(answer) ? answer[entity] : undefined;
    const row: unknown = Array.isArray(rows) ? rows[0] : null;
    return isRecord(row) && typeof row.Id === "string" ? row.Id : null;
  }

  /** The vendor or account of that name, made if it isn't there. */
  async #named(access: string, entity: "Vendor" | "Account", field: "DisplayName" | "Name", name: string, requestid: string, extra: Record<string, unknown>): Promise<string> {
    const text = theirs(name).slice(0, 100);
    const find = () => this.#find(access, entity, `${field} = ${quoted(text)}`);
    const known = await find();
    if (known) return known;
    try {
      return (await this.#create(access, entity, requestid, { [field]: text, ...extra })).Id;
    } catch (error) {
      // Names are unique: another purchase may have made it a moment ago.
      const made = error instanceof Refused ? await find() : null;
      if (made) return made;
      throw error;
    }
  }
}
