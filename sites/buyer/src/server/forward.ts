// Same-origin forwarding to the authority Worker (DECISIONS S3: Pages Functions call it
// through the AUTHORITY service binding). Until the binding is configured, every call answers
// 503 problem+json and nothing else.
//
// No route here takes a model key: there is no /llm/byok, BYOK traffic goes from the browser
// straight to the visitor's router (design §2.1). The forwarder passes only an explicit
// allowlist of request headers (so credential headers a careless client might send never
// reach the authority), passes the body as the exact bytes received, never logs headers or
// bodies, never reflects the request back, and returns the authority's response unchanged
// (including Stripe-Version on the Stripe webhook's answer).

/** The parts of the Pages Functions context these handlers use. */
export type ServiceBinding = { fetch: (request: Request) => Promise<Response> };
export type Env = { AUTHORITY?: ServiceBinding };
export type Context = { request: Request; env: Env };

/** Request headers never forwarded: model or provider credentials of any kind (none is on the allowlist). */
export const DROPPED_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "api-key", "anthropic-api-key", "openai-api-key", "x-goog-api-key"];

/** Request headers forwarded on every /api/* and /mcp call. Anything else is dropped. */
export const FORWARDED_HEADERS = [
  "accept", "accept-language", "content-type", "cookie", "idempotency-key", "user-agent",
  // MCP 2026-07-28 Streamable HTTP
  "mcp-protocol-version", "mcp-session-id", "last-event-id",
];

/**
 * Stripe's real-time Issuing authorization webhook (WS5, PR #24): the authority checks the
 * HMAC in Stripe-Signature over the raw body, so both pass byte for byte. Stripe sends no
 * session cookie; only these extra headers are added for this one route.
 */
export const STRIPE_WEBHOOK = { method: "POST", path: "/api/stripe/issuing-authorization", headers: ["stripe-signature", "stripe-version"] } as const;

/** The headers forwarded for `request`: the allowlist, plus Stripe's for the webhook route only. */
export function forwardedHeaderNames(request: Request): string[] {
  const { pathname } = new URL(request.url);
  const stripe = request.method === STRIPE_WEBHOOK.method && pathname === STRIPE_WEBHOOK.path;
  return stripe ? [...FORWARDED_HEADERS, ...STRIPE_WEBHOOK.headers] : FORWARDED_HEADERS;
}

/**
 * RFC 9457 problem details. The frozen api-error schema needs a reason_code and the
 * catalogue has none for "authority not connected", so this skeleton reply leaves it out
 * (proposal in the WS7 PR); it disappears once the binding exists.
 */
export function problem(status: number, title: string, detail: string): Response {
  return new Response(JSON.stringify({ type: "https://spendwrit.dev/problems/authority-unavailable", title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json", "cache-control": "no-store" },
  });
}

/** The request as the authority sees it: same method and URL, allowlisted headers, the body's exact bytes. */
export async function scrubbed(request: Request): Promise<Request> {
  const headers = new Headers();
  for (const name of forwardedHeaderNames(request)) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : null;
  return new Request(request.url, { method: request.method, headers, body, redirect: "manual" });
}

export async function forward(context: Context): Promise<Response> {
  const authority = context.env.AUTHORITY;
  if (!authority) {
    return problem(503, "Authority service not connected yet", "This SpendWrit sandbox endpoint is a skeleton; the authority service is not bound yet. Nothing was recorded.");
  }
  return authority.fetch(await scrubbed(context.request));
}
