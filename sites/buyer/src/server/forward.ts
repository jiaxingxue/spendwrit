// Same-origin forwarding to the authority Worker (DECISIONS S3: Pages Functions call it
// through the AUTHORITY service binding). Day 3 skeleton: until the binding is configured
// (WS4 ships services/authority), every call answers 503 problem+json and nothing else.
//
// No route here takes a model key: there is no /llm/byok, BYOK traffic goes from the
// browser straight to the visitor's router (design §2.1). As defence in depth the
// forwarder drops credential headers a careless client might send, never logs headers or
// bodies, and never reflects the request back.

/** The parts of the Pages Functions context these handlers use. */
export type ServiceBinding = { fetch: (request: Request) => Promise<Response> };
export type Env = { AUTHORITY?: ServiceBinding };
export type Context = { request: Request; env: Env };

/** Request headers never forwarded: model or provider credentials of any kind. */
export const DROPPED_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "api-key", "anthropic-api-key", "openai-api-key", "x-goog-api-key"];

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

/** The request as the authority sees it: same method, URL and body, minus credential headers. */
export function scrubbed(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of DROPPED_HEADERS) headers.delete(name);
  return new Request(request, { headers });
}

export async function forward(context: Context): Promise<Response> {
  const authority = context.env.AUTHORITY;
  if (!authority) {
    return problem(503, "Authority service not connected yet", "This SpendWrit sandbox endpoint is a skeleton; the authority service is not bound yet. Nothing was recorded.");
  }
  return authority.fetch(scrubbed(context.request));
}
