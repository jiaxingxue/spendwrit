/**
 * Payments test harness: the authority's real D1 SQL over node:sqlite (all migrations), the real
 * router (createApp) with persona sessions, a mock Stripe Issuing client and a settable clock.
 * Everything here is SYNTHETIC: cards, mandates, merchants, keys and events are made up per test.
 */
import type { RequestId } from "@spendwrit/contracts";
import { createApp } from "../../src/app.js";
import { base64url, type IdPrefix, type IdSource } from "../../src/ids.js";
import type { AuthorityService } from "../../src/service.js";
import { hmacSessionResolver, signSession, type Persona } from "../../src/session.js";
import { Store } from "../../src/store.js";
import { TestReceiptLog } from "../../test/receipt-log.js";
import { migratedDb } from "../../test/sqlite-d1.js";
import { Payments, type CardNetworkMode, type ClosedMandateForCard, type StepUpVerifier } from "../src/index.js";
import { signStripePayload } from "../src/signature.js";
import { MockStripeIssuingClient } from "../src/stripe.js";

/** Wed 13 Jan 2027, 17:00 UTC (synthetic judging-week date). */
export const T0 = Date.parse("2027-01-13T17:00:00Z");
export const ORG = "org_juniper_bakery";
export const OWNER: Persona = { actor_id: "usr_owner_jun", role: "owner", org_id: ORG };
export const REQUESTER: Persona = { actor_id: "usr_requester_rowan", role: "requester", org_id: ORG };

export const SYNTHETIC_NONCE = "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtY2hhaXJzLTAwMDE";

/** A closed mandate as WS2 would hand it over: $4,780.80 of chairs from Supplier A (synthetic). */
export function chairsMandate(overrides: Partial<ClosedMandateForCard> = {}): ClosedMandateForCard {
  return {
    mandate_id: "mdc_chairs_0001",
    request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
    org_id: ORG,
    demo_run: "default",
    nonce: SYNTHETIC_NONCE,
    amount: { amount_minor: 478080, currency: "USD" },
    merchant: { merchant_id: "spendwrit-supplier-a", network_id: "SYNTHA0001", category_code: "5021", country: "US" },
    expires_at: "2027-01-13T17:30:00Z",
    approved_action_digest: "c3ludGhldGljLWFwcHJvdmVkLWFjdGlvbi1kaWdlc3Q",
    ...overrides
  };
}

export const STEP_UP = {
  method: "webauthn_passkey",
  credential_id: "SYNTHETICcredential0001",
  challenge_id: "chl_SYNTHETIC01",
  assertion: { client_data_json: "e30", authenticator_data: "AAAA", signature: "AAAA" }
};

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

export interface AuthEventOptions {
  card?: string;
  amount?: number;
  currency?: string;
  network_id?: string;
  name?: string;
  category_code?: string;
  authorization?: string;
  livemode?: boolean;
  type?: string;
}

/** A Stripe `issuing_authorization.request` event, shaped like Stripe's (synthetic values). */
export function authEvent(o: AuthEventOptions = {}): string {
  const currency = o.currency ?? "usd";
  return JSON.stringify({
    id: "evt_SYNTHETIC_0001",
    object: "event",
    api_version: "2026-12-16.endive",
    type: o.type ?? "issuing_authorization.request",
    livemode: false,
    data: {
      object: {
        id: o.authorization ?? "iauth_SYNTHETIC_0001",
        object: "issuing.authorization",
        livemode: o.livemode ?? false,
        approved: false,
        amount: 0,
        currency,
        status: "pending",
        authorization_method: "online",
        card: { id: o.card ?? "ic_SYNTHETIC_mock_0001", object: "issuing.card", livemode: false },
        merchant_data: {
          name: o.name ?? "SUPPLIER A SYNTH",
          category: "office_and_commercial_furniture",
          category_code: o.category_code ?? "5021",
          network_id: o.network_id ?? "SYNTHA0001",
          city: "Sandbox City",
          country: "US"
        },
        pending_request: { amount: o.amount ?? 478080, currency, merchant_amount: o.amount ?? 478080, merchant_currency: currency, is_amount_controllable: false },
        metadata: {}
      }
    }
  });
}

export interface PaymentsHarnessOptions {
  /** CARD_NETWORK_MODE; default "stripe" (the WS5 tests as written). null = not set. */
  network?: CardNetworkMode | null;
  /** STRIPE_WEBHOOK_SECRET (null: not set). */
  secret?: string | null;
  /** SIM_NETWORK_WEBHOOK_SECRET (null: not set). Generated at test time by default. */
  simSecret?: string | null;
  deadlineMs?: number;
  freezeTimeoutMs?: number;
  stepUp?: StepUpVerifier;
}

export function paymentsHarness(options: PaymentsHarnessOptions = {}) {
  const d1 = migratedDb();
  const clock = { now: T0 };
  const stripe = new MockStripeIssuingClient();
  const receipts = new TestReceiptLog(d1);
  const ids = counterIds();
  // Made at test time, never stored (synthetic): webhook signing secret and session key.
  const secret = options.secret === null ? undefined : (options.secret ?? `whsec_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`);
  const simSecret = options.simSecret === null ? undefined : (options.simSecret ?? `SYNTHETIC_simnet_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`);
  const network = options.network === undefined ? "stripe" : options.network;
  const sessionKey = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const core = new Store(d1);
  const payments = new Payments({
    db: d1,
    core,
    network,
    stripe,
    webhookSecret: secret,
    simNetworkSecret: simSecret,
    cardholder: "ich_SYNTHETIC_juniper",
    now: () => clock.now,
    ids,
    receipts,
    versions: { policy_version: "juniper-bakery-2026.12", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" },
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.freezeTimeoutMs !== undefined ? { freezeTimeoutMs: options.freezeTimeoutMs } : {}),
    ...(options.stepUp ? { stepUp: options.stepUp } : {})
  });
  // The webhook and kill switch never touch the core service, so the router gets a stand-in.
  const app = createApp({} as AuthorityService, hmacSessionResolver(sessionKey, () => Math.floor(clock.now / 1000)), payments);
  const background: Promise<unknown>[] = [];
  const schedule = (work: Promise<unknown>) => {
    background.push(work);
  };

  async function settle(): Promise<void> {
    while (background.length > 0) await Promise.all(background.splice(0));
  }

  /** The fetcher the sim-acquirer's AUTHORITY service binding would be: the same router as Stripe's deliveries. */
  const authorityBinding = { fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init), schedule) };

  /** POST a signed event to the webhook route (signature made with `signWith`, default the current mode's secret). */
  async function deliver(body: string, opts: { signWith?: string; signedAt?: number; header?: string | null; tamper?: (b: string) => string } = {}) {
    const ts = opts.signedAt ?? Math.floor(clock.now / 1000);
    const modeSecret = network === "simulated" ? simSecret : secret;
    const header = opts.header !== undefined ? opts.header : await signStripePayload(body, opts.signWith ?? modeSecret ?? "whsec_none", ts);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (header !== null) headers["stripe-signature"] = header;
    const sent = opts.tamper ? opts.tamper(body) : body;
    const response = await app.fetch(new Request("https://spendwrit-buyer.pages.dev/api/stripe/issuing-authorization", { method: "POST", headers, body: sent }), schedule);
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  async function call(method: "GET" | "POST", path: string, o: { persona?: Persona; key?: string; body?: unknown } = {}) {
    const persona = o.persona ?? OWNER;
    const claims = { sub: persona.actor_id, role: persona.role, org: persona.org_id, exp: Math.floor(clock.now / 1000) + 3600, ...(persona.demo_run !== undefined ? { run: persona.demo_run } : {}) };
    const headers: Record<string, string> = { cookie: `__Host-spendwrit_session=${await signSession(claims, sessionKey)}` };
    if (o.key) headers["Idempotency-Key"] = o.key;
    if (o.body !== undefined) headers["content-type"] = "application/json";
    const response = await app.fetch(new Request(`https://spendwrit-buyer.pages.dev${path}`, { method, headers, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) }), schedule);
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  return { d1, clock, stripe, receipts, payments, secret, simSecret, network, authorityBinding, deliver, call, settle };
}

export function newRequestId(): RequestId {
  return crypto.randomUUID() as RequestId;
}
