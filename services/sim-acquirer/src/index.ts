/**
 * spendwrit-sim-acquirer Worker (WS5). SIMULATED acquiring for the sandbox; all data is synthetic.
 *
 * Reached only through a service binding from the supplier Workers (no route, no workers.dev URL):
 *   POST /authorize  body: contracts authorize-request.json  →  see authorize.ts for the answer.
 *
 * Modes:
 *   production: Stripe test helpers with STRIPE_SIM_ACQUIRER_KEY (Worker secret, restricted test
 *               key). Refuses every request unless the key is a test key (rk_test_ / sk_test_).
 *   preview/local: SIM_ACQUIRER_MODE = "mock" — in-memory, synthetic, no key at all. The mock is
 *               refused when DEPLOYMENT is production.
 */
import { authorize, parseAuthorizeRequest, type StripeTestHelpers } from "./authorize.js";
import { HttpStripeTestHelpers, isStripeTestKey, MockStripeTestHelpers } from "./stripe.js";

export interface Env {
  DEPLOYMENT: string;
  SIM_ACQUIRER_MODE?: string;
  /** Worker secret (production only): restricted Stripe test key, Issuing test helpers only. */
  STRIPE_SIM_ACQUIRER_KEY?: string;
}

const MAX_BODY_BYTES = 16 * 1024;
let mock: MockStripeTestHelpers | undefined;

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/** The Stripe side for this deployment, or null (refuse) when it is not safely configured. */
export function stripeFor(env: Env): StripeTestHelpers | null {
  if (env.SIM_ACQUIRER_MODE === "mock") {
    if (env.DEPLOYMENT === "production") return null;
    mock ??= new MockStripeTestHelpers();
    return mock;
  }
  if (!isStripeTestKey(env.STRIPE_SIM_ACQUIRER_KEY)) return null;
  return new HttpStripeTestHelpers(env.STRIPE_SIM_ACQUIRER_KEY);
}

export async function handle(request: Request, stripe: StripeTestHelpers | null): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/authorize") return reply(404, { status: "error", detail: "not found" });
  if (request.method !== "POST") return reply(405, { status: "error", detail: "POST only" });
  if (!stripe) {
    // Never log or echo the key: say only that it is not usable.
    console.error("sim-acquirer: no usable Stripe test key or mock; refusing");
    return reply(503, { status: "error", detail: "sim-acquirer is not configured (test key required)" });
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
  const result = await authorize(parsed, stripe);
  return reply(result.status, result.body);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, stripeFor(env));
    } catch (error) {
      console.error("sim-acquirer: unhandled error", (error as Error)?.name);
      return reply(500, { status: "error", detail: "internal error" });
    }
  }
};
