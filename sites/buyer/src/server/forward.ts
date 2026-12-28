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

/** Request headers forwarded on every /api/* and /mcp call (Stripe's and Slack's routes drop `cookie`). Anything else is dropped. */
export const FORWARDED_HEADERS = [
  "accept", "accept-language", "content-type", "cookie", "idempotency-key", "user-agent",
  // A visitor asks for a supplier test on their own purchase (services/authority/src/demo-tests.ts).
  "spendwrit-demo-test",
  // MCP 2026-07-28 Streamable HTTP (docs/specification/2026-07-28/basic/transports/
  // streamable-http.mdx): the server MUST validate Origin; every POST carries
  // MCP-Protocol-Version and Mcp-Method, and tools/call, resources/read and prompts/get
  // carry Mcp-Name (servers reject a request whose headers are missing or differ from the body).
  "origin", "mcp-protocol-version", "mcp-method", "mcp-name",
  // Earlier MCP versions only: 2026-07-28 removed sessions and resumable streams, and its
  // servers ignore these. Kept so an older client still reaches the authority unchanged.
  "mcp-session-id", "last-event-id",
  // Cloudflare's visitor address (set by the edge, not by the client). Not a credential: the
  // authority uses it only as the counter key for its rate limits on POST /api/session and
  // /mcp tools/call. Only this authority allowlist carries it: the supplier forwarder
  // (sites/shared/forward.ts) has its own list without it, and /llm/default builds its
  // upstream headers from scratch, so it never reaches a supplier or a model router.
  "cf-connecting-ip",
];

/**
 * MCP 2026-07-28 `Mcp-Param-{Name}` headers, mirrored by clients from tool arguments marked
 * `x-mcp-header`. The names depend on each tool's schema, so they pass by prefix. They carry
 * argument values only; the browser guard (public/settings.js) refuses any header value with
 * the visitor's model key in it.
 */
export const FORWARDED_PREFIXES = ["mcp-param-"];

/**
 * Stripe's real-time Issuing authorization webhook (WS5, PR #24): the authority checks the
 * HMAC in Stripe-Signature over the raw body, so both pass byte for byte. Stripe sends no
 * session cookie; only these extra headers are added for this one route.
 */
export const STRIPE_WEBHOOK = { method: "POST", path: "/api/stripe/issuing-authorization", headers: ["stripe-signature", "stripe-version"] } as const;

/**
 * Slack's button clicks on approval cards: the authority checks the HMAC in X-Slack-Signature over
 * the timestamp and the raw body, so all three pass unchanged, on this one route. No session cookie.
 */
export const SLACK_INTERACTIONS = { method: "POST", path: "/api/slack/interactions", headers: ["x-slack-signature", "x-slack-request-timestamp"] } as const;

/**
 * The headers forwarded for `request`: the allowlist and any `Mcp-Param-*` it carries; on the
 * Stripe and Slack routes, plus that sender's own and without `cookie` (neither sends a session).
 */
export function forwardedHeaderNames(request: Request): string[] {
  const { pathname } = new URL(request.url);
  const signed = [STRIPE_WEBHOOK, SLACK_INTERACTIONS].find((r) => request.method === r.method && pathname === r.path);
  const prefixed = [...request.headers.keys()].filter((h) => FORWARDED_PREFIXES.some((p) => h.startsWith(p) && h.length > p.length));
  const base = signed ? [...FORWARDED_HEADERS.filter((h) => h !== "cookie"), ...signed.headers] : [...FORWARDED_HEADERS];
  return [...base, ...prefixed];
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
  return scrubbedWith(request, forwardedHeaderNames(request));
}

/**
 * `request` with only the headers in `names` (lowercase), same method and URL, and the body's
 * exact bytes. Shared with the other origins' forwarders (sites/shared/forward.ts), which pass
 * their own allowlists.
 */
export async function scrubbedWith(request: Request, names: readonly string[]): Promise<Request> {
  const headers = new Headers();
  for (const name of names) {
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
