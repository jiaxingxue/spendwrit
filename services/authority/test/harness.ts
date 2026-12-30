/**
 * Unit-test harness: the real AuthorityService over node:sqlite (same migrations), the real
 * policy-guard engine with Cedar WASM (Node build), fixture suppliers that sign real ES256 quotes,
 * a settable clock and predictable IDs. Synthetic data only.
 */
import type { DecisionClient, PolicyEngine } from "@spendwrit/contracts";
import { InMemoryNonceStore } from "@spendwrit/mandates";
import { createPolicyEngine, JUNIPER_BAKERY_POLICY } from "@spendwrit/policy-guard";
import { cedarWasmAuthorizer } from "@spendwrit/policy-guard/cedar-wasm-node";
import { Approvals, type ApprovalsDeps } from "../src/approvals.js";
import { createApp } from "../src/app.js";
import { Checkout } from "../src/checkout.js";
import { GoodsReceipts } from "../src/goods.js";
import { NoOpinionDecisionClient } from "../src/decisions.js";
import { Payouts } from "../src/payout.js";
import { Passkeys } from "../src/passkeys.js";
import { base64url, type IdPrefix, type IdSource } from "../src/ids.js";
import { REFRESH_AFTER_MS, Sanctions } from "../src/sanctions.js";
import { loadList } from "./sanctions-support.js";
import { AuthorityService } from "../src/service.js";
import { QuickBooks, type QuickBooksDeps } from "../src/quickbooks.js";
import { hmacSessionResolver, signSession, type Persona } from "../src/session.js";
import { SlackApprovals, type SlackDeps } from "../src/slack.js";
import { Store } from "../src/store.js";
import { FixtureSupplierClient, type CheckoutClient, type SupplierClient } from "../src/suppliers.js";
import { Payments } from "../payments/src/index.js";
import { TestReceiptLog } from "./receipt-log.js";
import { migratedDb } from "./sqlite-d1.js";

/** Wed 13 Jan 2027, 17:00 UTC (judging-period date; synthetic). */
export const T0 = Date.parse("2027-01-13T17:00:00Z");

export const REQUESTER: Persona = { actor_id: "usr_requester_rowan", role: "requester", org_id: "org_juniper_bakery" };
export const OTHER_REQUESTER: Persona = { actor_id: "usr_requester_sam", role: "requester", org_id: "org_juniper_bakery" };
export const MANAGER: Persona = { actor_id: "usr_manager_avery", role: "manager", org_id: "org_juniper_bakery" };
export const RECEIVER: Persona = { actor_id: "usr_receiver_kai", role: "receiver", org_id: "org_juniper_bakery" };

export const CHAIRS = {
  items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 20, requirements: ["ergonomic", "lumbar support"] }],
  budget_cap: { amount_minor: 600000, currency: "USD" },
  need_by: "2027-01-30"
};

export const STAPLER = {
  items: [{ description: "Desk stapler", quantity: 1, requirements: [] }],
  budget_cap: { amount_minor: 30000, currency: "USD" },
  need_by: "2027-01-30"
};

/** A fresh UUID v4 the way the browser makes request IDs. */
export function requestId(): string {
  return crypto.randomUUID();
}

export function counterIds(): IdSource {
  const counts = new Map<IdPrefix, number>();
  return {
    next(prefix) {
      const n = (counts.get(prefix) ?? 0) + 1;
      counts.set(prefix, n);
      return `${prefix}_test${String(n).padStart(4, "0")}`;
    }
  };
}

export interface HarnessOptions {
  decisions?: DecisionClient;
  suppliers?: SupplierClient | null;
  faults?: string;
  /** Notes on the fixture suppliers' quotes, by merchant ID. */
  notes?: Record<string, string>;
  /** Names on the sanctions list, read just now. Null: there is no list. Default: one that no supplier is on. */
  sanctioned?: readonly string[] | null;
  supplierTimeoutMs?: number;
  jevDeadlineMs?: number;
  /** Wraps the real policy engine (for example, to record its inputs). */
  engine?: (engine: PolicyEngine) => PolicyEngine;
  /** Keys for approvals, when not the harness deployment's own. */
  approvalKeys?: ApprovalsDeps["keys"];
  /** Suppliers with a checkout. Without them an approved purchase stays approved. */
  checkout?: CheckoutClient;
  /** Slack on, with these settings and this stand-in for Slack's API. */
  slack?: Required<Pick<SlackDeps, "config" | "fetch">>;
  /** DEMO_TESTS = "on": a visitor's own supplier tests (demo-tests.ts). */
  demoTests?: boolean;
  /** QuickBooks on, with these settings and this stand-in for Intuit. */
  quickbooks?: Required<Pick<QuickBooksDeps, "config" | "fetch">>;
}

/** The simulated card network's signing secret in these tests; it guards nothing. */
export const SIM_SECRET = "synthetic-simnet-secret-for-unit-tests-only";

export function harness(options: HarnessOptions = {}) {
  const d1 = migratedDb();
  const clock = { now: T0 };
  const list = new Sanctions({ db: d1, now: () => clock.now, fetch: () => Promise.reject(new Error("no Treasury in these tests")) });
  // Stands in for the daily read, however far a test moves the clock.
  let read = -Infinity;
  const readDaily = async () => {
    if (options.sanctioned === null || clock.now - read < REFRESH_AFTER_MS) return;
    read = clock.now;
    await loadList(d1, clock.now, options.sanctioned);
  };
  const sanctions = {
    screen: async (name: string) => (await readDaily(), list.screen(name))
  };
  const receipts = new TestReceiptLog(d1);
  const fixtures = new FixtureSupplierClient(() => clock.now, FixtureSupplierClient.parseFaults(options.faults));
  Object.assign(fixtures.notes, options.notes);
  const store = new Store(d1);
  const background: Promise<unknown>[] = [];
  const ids = counterIds();
  const payments = new Payments({
    db: d1,
    core: store,
    network: "simulated",
    stripe: null,
    webhookSecret: undefined,
    simNetworkSecret: SIM_SECRET,
    cardholder: undefined,
    now: () => clock.now,
    ids,
    receipts,
    versions: { policy_version: JUNIPER_BAKERY_POLICY.policy_version, model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" }
  });
  const ledger = new InMemoryNonceStore(() => Math.floor(clock.now / 1000));
  const quickbooks = options.quickbooks ? new QuickBooks({ ...options.quickbooks, store, receipts, ids, now: () => clock.now, origin: "https://spendwrit-buyer.pages.dev", sleep: () => new Promise((resolve) => setTimeout(resolve, 1)) }) : null;
  const payouts = new Payouts(d1);
  const checkout = new Checkout({ ...(quickbooks ? { onPaid: (id: string) => quickbooks.sync(id) } : {}), store, receipts, keys: receipts.signingKeys, ids, now: () => clock.now, payments, suppliers: options.checkout ?? null, issuer: "https://spendwrit-buyer.pages.dev", supplierTimeoutMs: options.supplierTimeoutMs ?? 200, ledger, demoTests: options.demoTests ?? false, evaluateAllowance: (id) => service.evaluateAllowance(id), payouts, holdForPayout: (id, expires_at, reading) => service.holdForPayout(id, expires_at, reading), screenSupplier: (supplier) => service.screenSupplier(supplier) });
  const service: AuthorityService = new AuthorityService({
    payouts,
    store,
    engine: (options.engine ?? ((e) => e))(createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion: "authority-0.1.0+test" })),
    decisions: options.decisions ?? new NoOpinionDecisionClient(),
    receipts,
    suppliers: options.suppliers === undefined ? fixtures : options.suppliers,
    sanctions,
    ids,
    now: () => clock.now,
    config: JUNIPER_BAKERY_POLICY,
    runtimeVersion: "authority-0.1.0+test",
    buyerOrigin: "https://spendwrit-buyer.pages.dev",
    supplierTimeoutMs: options.supplierTimeoutMs ?? 200,
    jevDeadlineMs: options.jevDeadlineMs ?? 200,
    demoTests: options.demoTests ?? false,
    recoverCheckout: (row) => checkout.recover(row),
    onCard: async (card, scope) => slack?.post(card, scope),
    onAllowed: (requisition_id) => checkout.start(requisition_id)
  });
  // Made at test time, never stored: 32 random bytes, base64url.
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const sessions = hmacSessionResolver(secret, () => Math.floor(clock.now / 1000));
  const passkeys = new Passkeys({ db: d1, ids, now: () => clock.now, site: { origin: "https://spendwrit-buyer.pages.dev" } });
  const approvals: Approvals = new Approvals({ store, payouts, passkeys, receipts, keys: options.approvalKeys ?? receipts.signingKeys, ids, now: () => clock.now, evaluate: (id, approver, confirmed) => service.checkApproval(id, approver, undefined, confirmed) });
  const slack: SlackApprovals | null = options.slack ? new SlackApprovals({ ...options.slack, db: d1, cards: approvals.cards, approvals, checkout, now: () => clock.now }) : null;
  const app = createApp(service, sessions, null, null, null, null, approvals, checkout, slack, quickbooks, new GoodsReceipts({ store, receipts, ids, now: () => clock.now }), passkeys);
  const schedule = (work: Promise<unknown>) => {
    background.push(work);
  };

  async function cookie(persona: Persona, expOffset = 3600): Promise<string> {
    const claims = { sub: persona.actor_id, role: persona.role, org: persona.org_id, exp: Math.floor(clock.now / 1000) + expOffset, ...(persona.demo_run !== undefined ? { run: persona.demo_run } : {}) };
    return `__Host-spendwrit_session=${await signSession(claims, secret)}`;
  }

  async function call(method: "GET" | "POST", path: string, options: { persona?: Persona | null; key?: string | null; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...options.headers };
    const persona = options.persona === undefined ? REQUESTER : options.persona;
    if (options.cookie !== undefined) headers.cookie = options.cookie;
    else if (persona) headers.cookie = await cookie(persona);
    if (options.key) headers["Idempotency-Key"] = options.key;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const request = new Request(`https://spendwrit-buyer.pages.dev${path}`, { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
    const response = await app.fetch(request, schedule);
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  /** Wait for every background quote round started so far. */
  async function settle(): Promise<void> {
    while (background.length > 0) {
      await Promise.all(background.splice(0));
    }
  }

  async function count(table: string): Promise<number> {
    return ((await d1.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0) as number;
  }

  return { d1, store, passkeys, service, approvals, payments, checkout, quickbooks, ledger, app, schedule, sessions, receipts, fixtures, clock, call, cookie, settle, count };
}
