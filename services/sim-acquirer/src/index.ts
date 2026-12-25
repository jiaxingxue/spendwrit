/**
 * spendwrit-sim-acquirer Worker (WS5). SIMULATED acquiring for the sandbox; all data is synthetic.
 *
 * Reached only through a service binding from the supplier Workers (no route, no workers.dev URL):
 *   POST /authorize  body: contracts authorize-request.json  →  see authorize.ts for the answer.
 *
 * CARD_NETWORK_MODE (Worker var, required; no default):
 *   "stripe":    Stripe Issuing test helpers. Production: STRIPE_SIM_ACQUIRER_KEY (Worker secret,
 *                restricted test key; refused unless rk_test_ / sk_test_). Preview/local may use
 *                SIM_ACQUIRER_MODE = "mock" (in-memory; refused when DEPLOYMENT is production).
 *   "simulated": the "Simulated card network" (simulated.ts): no Stripe call; a Stripe-shaped,
 *                Stripe-signed event goes to the authority's webhook over the AUTHORITY binding,
 *                signed with SIM_NETWORK_WEBHOOK_SECRET.
 *   anything else, or missing: every request is refused (503).
 * The mode is read from configuration only. A Stripe failure in stripe mode is a 502 error; it never
 * sends the charge over the simulated network.
 */
import { authorize, parseAuthorizeRequest, type StripeTestHelpers } from "./authorize.js";
import { SimulatedCardNetwork, usableSimNetworkSecret, type FetcherLike } from "./simulated.js";
import { HttpStripeTestHelpers, isStripeTestKey, MockStripeTestHelpers } from "./stripe.js";

export interface Env {
  DEPLOYMENT: string;
  /** "stripe" | "simulated". Required: missing or unknown refuses every request. */
  CARD_NETWORK_MODE?: string;
  SIM_ACQUIRER_MODE?: string;
  /** Worker secret (production only): restricted Stripe test key, Issuing test helpers only. */
  STRIPE_SIM_ACQUIRER_KEY?: string;
  /** Simulated mode: the simulated card network's signing secret (same value as the authority's). */
  SIM_NETWORK_WEBHOOK_SECRET?: string;
  /** Simulated mode: service binding to the authority Worker. */
  AUTHORITY?: FetcherLike;
}

/** What answers an authorize request: Stripe test helpers, or the simulated card network. */
export type Backend = StripeTestHelpers | SimulatedCardNetwork;

const MAX_BODY_BYTES = 16 * 1024;
let mock: MockStripeTestHelpers | undefined;
let simulated: { authority: FetcherLike; secret: string; network: SimulatedCardNetwork } | undefined;

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/** The Stripe side for this deployment in stripe mode, or null (refuse) when it is not safely configured. */
export function stripeFor(env: Env): StripeTestHelpers | null {
  if (env.CARD_NETWORK_MODE !== "stripe") return null;
  if (env.SIM_ACQUIRER_MODE === "mock") {
    if (env.DEPLOYMENT === "production") return null;
    mock ??= new MockStripeTestHelpers();
    return mock;
  }
  if (!isStripeTestKey(env.STRIPE_SIM_ACQUIRER_KEY)) return null;
  return new HttpStripeTestHelpers(env.STRIPE_SIM_ACQUIRER_KEY);
}

/** The simulated card network in simulated mode, or null (refuse) without a binding or a usable secret. */
export function simulatedNetworkFor(env: Env): SimulatedCardNetwork | null {
  if (env.CARD_NETWORK_MODE !== "simulated") return null;
  const secret = usableSimNetworkSecret(env.SIM_NETWORK_WEBHOOK_SECRET, env.DEPLOYMENT);
  if (!secret || !env.AUTHORITY) return null;
  if (!simulated || simulated.authority !== env.AUTHORITY || simulated.secret !== secret) {
    simulated = { authority: env.AUTHORITY, secret, network: new SimulatedCardNetwork(env.AUTHORITY, secret) };
  }
  return simulated.network;
}

/** Exactly one backend for the configured mode; null refuses. Never one mode standing in for the other. */
export function backendFor(env: Env): Backend | null {
  if (env.CARD_NETWORK_MODE === "stripe") return stripeFor(env);
  if (env.CARD_NETWORK_MODE === "simulated") return simulatedNetworkFor(env);
  return null;
}

export async function handle(request: Request, backend: Backend | null): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/authorize") return reply(404, { status: "error", detail: "not found" });
  if (request.method !== "POST") return reply(405, { status: "error", detail: "POST only" });
  if (!backend) {
    // Never log or echo a key or secret: say only that it is not usable.
    console.error("sim-acquirer: CARD_NETWORK_MODE unset/unknown, or its key, secret or binding is missing; refusing");
    return reply(503, { status: "error", detail: "sim-acquirer is not configured (CARD_NETWORK_MODE and its test key or simulated network secret required)" });
  }
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return reply(415, { status: "error", detail: "Content-Type must be application/json" });
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return reply(413, { status: "error", detail: "body too large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return reply(400, { status: "error", detail: "body is not JSON" });
  }
  const parsed = parseAuthorizeRequest(body);
  if (!parsed) return reply(400, { status: "error", detail: "body does not match authorize-request.json" });
  const result = backend instanceof SimulatedCardNetwork ? await backend.authorize(parsed) : await authorize(parsed, backend);
  return reply(result.status, result.body);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, backendFor(env));
    } catch (error) {
      console.error("sim-acquirer: unhandled error", (error as Error)?.name);
      return reply(500, { status: "error", detail: "internal error" });
    }
  }
};
