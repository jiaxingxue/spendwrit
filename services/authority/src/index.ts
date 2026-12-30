/**
 * SpendWrit authority Worker entry (WS4). Wires D1, policy-guard with Cedar WASM (Cedar runs only
 * here, server side), the Jev seam, the receipt seam and the supplier seam. Sandbox only; all data
 * is synthetic. No secret is read from config: SESSION_HMAC_KEY is a Worker secret.
 */
import { CONTRACT_VERSION, type HttpsOrigin } from "@spendwrit/contracts";
import { createPolicyEngine, JUNIPER_BAKERY_POLICY } from "@spendwrit/policy-guard";
import { cedarWasmAuthorizer } from "@spendwrit/policy-guard/cedar-wasm-worker";
import { NonceLedgerClient, type DurableObjectStubLike } from "@spendwrit/mandates";
import { createMcpServer, originPolicy } from "../mcp/src/index.js";
import { cardNetworkModeFrom, deadlineFrom, Payments, simNetworkSecretFor, stripeClientFor, type PaymentsEnv } from "../payments/src/index.js";
import { Approvals } from "./approvals.js";
import { createApp } from "./app.js";
import { Checkout } from "./checkout.js";
import type { D1DatabaseLike } from "./d1.js";
import { decisionClientFor, type DecisionServiceEnv } from "./decision-service.js";
import { GoodsReceipts } from "./goods.js";
import { json, problem } from "./http.js";
import { randomIds } from "./ids.js";
import { HttpSupplierClient, SupplierKeyCache } from "./http-suppliers.js";
import { isKeyDirectory, keyDirectory } from "./key-directory.js";
import { MandateStore } from "./mandates.js";
import { atPreview, previewPr, supplierTransport } from "./preview-origin.js";
import { QuickBooks, quickBooksConfigFrom, type QuickBooksEnv } from "./quickbooks.js";
import type { RateLimitEnv } from "./rate-limit.js";
import { D1ReceiptLog } from "./receipts.js";
import { signedReceiptChains } from "./receipt-chains.js";
import { ReceiptRoutes } from "./receipt-routes.js";
import { FILES, PART_BYTES, Sanctions } from "./sanctions.js";
import { AuthorityService } from "./service.js";
import { Payouts } from "./payout.js";
import { Passkeys } from "./passkeys.js";
import { endDemoRun, PersonaSwitch } from "./persona-switch.js";
import { hmacSessionResolver } from "./session.js";
import { SigningKeys, type SigningKeyEnv } from "./signing-keys.js";
import { SlackApprovals, slackConfigFrom, type SlackEnv } from "./slack.js";
import { Store } from "./store.js";
import { headOverTls } from "./treasury.js";
import { pinsFor } from "./supplier-keys.js";
import { FixtureSupplierClient, SUPPLIER_DIRECTORY, type SupplierClient } from "./suppliers.js";

/** The one ledger instance; the Supplier Kit reads the same name (services/supplier-kit/src/index.ts). */
const NONCE_LEDGER_NAME = "closed-mandate-nonces-v1";

export interface Env extends PaymentsEnv, SigningKeyEnv, RateLimitEnv, SlackEnv, DecisionServiceEnv, QuickBooksEnv {
  AUTHORITY_DB: D1DatabaseLike;
  /** "production" | "preview" | "local" (wrangler vars). */
  DEPLOYMENT: string;
  /** Authority build, semver + git SHA, for versions.runtime_version. */
  RUNTIME_VERSION: string;
  BUYER_ORIGIN: string;
  /** "fixtures" = in-process synthetic suppliers (refused when DEPLOYMENT is production); "http" = the Supplier Kit origins, signed requests. */
  SUPPLIER_MODE?: string;
  /** Fixture faults for tests, e.g. "spendwrit-supplier-c:timeout". */
  FIXTURE_SUPPLIER_FAULTS?: string;
  SUPPLIER_TIMEOUT_MS?: string;
  /** "on" lets a visitor make one purchase of their own a supplier test (demo-tests.ts). Anything else: off. */
  DEMO_TESTS?: string;
  /** Optional service bindings to the Supplier Kit Workers. Unbound, they are reached at their public origins. */
  SUPPLIER_A?: Fetcher;
  SUPPLIER_B?: Fetcher;
  SUPPLIER_C?: Fetcher;
  /** Stands in for the Treasury's server in the workerd tests. Never bound in a deployment. */
  TREASURY?: Fetcher;
  /** Bytes of the sanctions list that one run of the timer reads. Unset: the free plan's size (sanctions.ts). */
  SANCTIONS_PART_BYTES?: string;
  /** The NonceLedger Durable Object of services/nonce-ledger. Optional: D1 is what refuses a used nonce. */
  NONCE_LEDGER?: { idFromName(name: string): unknown; get(id: never): DurableObjectStubLike };
  /** Worker secret (never in wrangler config): base64url HMAC key for persona session cookies. */
  SESSION_HMAC_KEY?: string;
}

interface Fetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** Imported signing keys, per isolate. `env` is one object for the life of an isolate; a new one means new secrets. */
let signingKeys: { env: Env; keys: SigningKeys } | undefined;
function keysFor(env: Env): SigningKeys {
  if (signingKeys?.env !== env) signingKeys = { env, keys: new SigningKeys(env, env.AUTHORITY_DB) };
  return signingKeys.keys;
}
let engine: { version: string; engine: ReturnType<typeof createPolicyEngine> } | undefined;
const supplierKeys = new SupplierKeyCache();
let fixtureSuppliers: { faults: string | undefined; client: FixtureSupplierClient } | undefined;

function policyEngine(runtimeVersion: string) {
  if (!engine || engine.version !== runtimeVersion) {
    engine = { version: runtimeVersion, engine: createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion }) };
  }
  return engine.engine;
}

/** Null (quote requests answer 503, nothing written) unless SUPPLIER_MODE names a client this deployment can run. */
async function supplierClient(env: Env, keys: SigningKeys, agent: HttpsOrigin, pr: number | null): Promise<SupplierClient | null> {
  if (env.SUPPLIER_MODE === "fixtures" && env.DEPLOYMENT !== "production") {
    if (!fixtureSuppliers || fixtureSuppliers.faults !== env.FIXTURE_SUPPLIER_FAULTS) {
      fixtureSuppliers = { faults: env.FIXTURE_SUPPLIER_FAULTS, client: new FixtureSupplierClient(() => Date.now(), FixtureSupplierClient.parseFaults(env.FIXTURE_SUPPLIER_FAULTS)) };
    }
    return fixtureSuppliers.client;
  }
  if (env.SUPPLIER_MODE !== "http") return null;
  const key = await keys.signer("web_bot_auth").catch(() => null);
  const bindings: Record<string, Fetcher | undefined> = { "spendwrit-supplier-a": env.SUPPLIER_A, "spendwrit-supplier-b": env.SUPPLIER_B, "spendwrit-supplier-c": env.SUPPLIER_C };
  const routes = Object.values(SUPPLIER_DIRECTORY).flatMap((supplier) => {
    const binding = bindings[supplier.merchant_id];
    // A local run has no preview or production site to call: it reaches bound Workers only.
    const origin = env.DEPLOYMENT === "local" && binding ? supplier.origin : supplierTransport(supplier, env.BUYER_ORIGIN, pr, env.DEPLOYMENT);
    return origin ? [{ supplier, origin, fetch: (url: string, init: RequestInit) => (binding ?? globalThis).fetch(url, init) }] : [];
  });
  if (!key || routes.length !== Object.keys(SUPPLIER_DIRECTORY).length) {
    console.error("authority: SUPPLIER_MODE is http but", key ? "this request names no supplier origins" : "there is no Web Bot Auth signing key");
    return null;
  }
  return new HttpSupplierClient({ routes, key: { keyid: key.kid, privateKey: key.privateKey }, agent, now: () => Date.now(), keyCache: supplierKeys, pins: pinsFor(env.DEPLOYMENT) });
}

const sanctionsFor = (env: Env) => new Sanctions({
  db: env.AUTHORITY_DB,
  now: () => Date.now(),
  part_bytes: Number(env.SANCTIONS_PART_BYTES) || PART_BYTES,
  fetch: (url, init) => {
    if (!FILES.includes(url as (typeof FILES)[number])) return fetch(url, init);
    return env.TREASURY ? env.TREASURY.fetch(url, init) : headOverTls(url, init.headers as Record<string, string>, init.signal!);
  }
});

export default {
  /** The one-minute timer (wrangler.toml, [triggers]): a part of the sanctions list, when one is due. */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await sanctionsFor(env).readPart();
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(env.BUYER_ORIGIN ?? "") || !env.RUNTIME_VERSION) {
      return problem("misconfigured", { detail: "BUYER_ORIGIN or RUNTIME_VERSION is missing" });
    }
    const store = new Store(env.AUTHORITY_DB);
    const keys = keysFor(env);
    const receipts = new D1ReceiptLog(env.AUTHORITY_DB, keys);
    const payments = new Payments({
      db: env.AUTHORITY_DB,
      core: store,
      // Explicit only: no default, and nothing below can change it (a Stripe error stays an error).
      network: cardNetworkModeFrom(env.CARD_NETWORK_MODE),
      stripe: stripeClientFor(env),
      webhookSecret: env.STRIPE_WEBHOOK_SECRET,
      simNetworkSecret: simNetworkSecretFor(env),
      cardholder: env.STRIPE_ISSUING_CARDHOLDER,
      now: () => Date.now(),
      ids: randomIds,
      receipts,
      versions: { policy_version: JUNIPER_BAKERY_POLICY.policy_version, model_version: "none", runtime_version: env.RUNTIME_VERSION, contract_version: CONTRACT_VERSION },
      deadlineMs: deadlineFrom(env)
    });
    // The authorization webhook has a 2-second budget: answer it before building the policy engine.
    if (payments.isWebhook(request)) {
      return payments.webhook(request, (work) => ctx.waitUntil(work));
    }
    if (request.method === "GET" && new URL(request.url).pathname === "/api/sanctions-list") return json(await sanctionsFor(env).status());
    if (isKeyDirectory(request)) return keyDirectory(request, keys);
    const buyerOrigin = env.BUYER_ORIGIN as HttpsOrigin;
    const pr = previewPr(request.url, buyerOrigin, env.DEPLOYMENT);
    const issuer = atPreview(buyerOrigin, pr);
    const timeout = Number(env.SUPPLIER_TIMEOUT_MS ?? "8000");
    const supplierTimeoutMs = Number.isSafeInteger(timeout) && timeout >= 100 && timeout <= 20000 ? timeout : 8000;
    const sanctions = sanctionsFor(env);
    const suppliers = await supplierClient(env, keys, issuer, pr);
    const quickBooksConfig = quickBooksConfigFrom(env);
    const quickbooks = quickBooksConfig && new QuickBooks({ config: quickBooksConfig, store, receipts, ids: randomIds, now: () => Date.now(), origin: buyerOrigin, limiter: env.SESSION_LIMITER });
    const payouts = new Payouts(env.AUTHORITY_DB);
    const checkout = new Checkout({
      payouts,
      holdForPayout: (id, expires_at, reading) => service.holdForPayout(id, expires_at, reading),
      store,
      receipts,
      keys,
      ids: randomIds,
      now: () => Date.now(),
      payments,
      suppliers: suppliers instanceof HttpSupplierClient ? suppliers : null,
      issuer,
      supplierTimeoutMs,
      demoTests: env.DEMO_TESTS === "on",
      ...(quickbooks ? { onPaid: (id: string) => quickbooks.sync(id) } : {}),
      evaluateAllowance: (id) => service.evaluateAllowance(id),
      screenSupplier: (supplier) => service.screenSupplier(supplier),
      ledger: env.NONCE_LEDGER ? new NonceLedgerClient(env.NONCE_LEDGER.get(env.NONCE_LEDGER.idFromName(NONCE_LEDGER_NAME) as never)) : null
    });
    const service: AuthorityService = new AuthorityService({
      payouts,
      store,
      engine: policyEngine(env.RUNTIME_VERSION),
      decisions: decisionClientFor(env, env.DEPLOYMENT, env.AUTHORITY_DB),
      receipts,
      suppliers,
      sanctions,
      ids: randomIds,
      now: () => Date.now(),
      config: JUNIPER_BAKERY_POLICY,
      runtimeVersion: env.RUNTIME_VERSION,
      buyerOrigin: issuer,
      supplierTimeoutMs,
      jevDeadlineMs: 1500,
      demoTests: env.DEMO_TESTS === "on",
      recoverCheckout: (row) => checkout.recover(row),
      onCard: async (card, scope) => slack?.post(card, scope),
      onAllowed: (requisition_id) => checkout.start(requisition_id)
    });
    const passkeys = new Passkeys({ db: env.AUTHORITY_DB, ids: randomIds, now: () => Date.now(), site: { origin: issuer } });
    const approvals: Approvals = new Approvals({ store, payouts, passkeys, receipts, keys, ids: randomIds, now: () => Date.now(), evaluate: (id, approver, confirmed) => service.checkApproval(id, approver, undefined, confirmed) });
    const slackConfig = slackConfigFrom(env);
    const slack: SlackApprovals | null = slackConfig && new SlackApprovals({ config: slackConfig, db: env.AUTHORITY_DB, cards: approvals.cards, approvals, checkout, now: () => Date.now() });
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    const sessions = hmacSessionResolver(env.SESSION_HMAC_KEY, nowSeconds);
    const personaSwitch = new PersonaSwitch({ secret: env.SESSION_HMAC_KEY, buyerOrigin: env.BUYER_ORIGIN, deployment: env.DEPLOYMENT, sessions, nowSeconds,
      endRun: endDemoRun(store, payments.store, () => Date.now()),
      limiter: env.SESSION_LIMITER
    });
    const receiptRoutes = new ReceiptRoutes({ log: receipts, keys, sessions, now: () => Date.now(), issuer });
    const mcp = createMcpServer({ service, sessions, origins: originPolicy(env.BUYER_ORIGIN, env.DEPLOYMENT), mandates: new MandateStore(env.AUTHORITY_DB), receipts: signedReceiptChains({ log: receipts, keys, issuer, now: () => Date.now() }), issuer, now: () => Date.now(), limits: { run: env.MCP_RUN_LIMITER, address: env.MCP_ADDRESS_LIMITER } });
    const app = createApp(service, sessions, payments, personaSwitch, mcp, receiptRoutes, approvals, checkout, slack, quickbooks, new GoodsReceipts({ store, receipts, ids: randomIds, now: () => Date.now() }), passkeys);
    return app.fetch(request, (work) => ctx.waitUntil(work));
  }
};
