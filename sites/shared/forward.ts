// Same-origin Pages Functions for the Supplier A/B/C storefronts and the Verifier
// (DECISIONS S3: a Pages Function reaches its back-end Worker through a service binding).
//
// Each origin forwards a fixed list of paths and methods to one Worker and nothing else:
//   suppliers  SUPPLIER_KIT -> spendwrit-supplier-kit-<a|b|c>  (services/supplier-kit routes)
//   verifier   RECEIPTS     -> spendwrit-authority             (read-only receipt export)
// Without its binding, every forwarded route answers 503 problem+json and nothing is recorded.
//
// No route here takes a model key: these origins have no /llm route at all, and BYOK
// traffic goes from the browser straight to the visitor's router (design §2.1). As on the
// Buyer Desk, credential headers a careless client might send are dropped before
// forwarding (sites/buyer/src/server/forward.ts), and nothing is logged or reflected.
//
// Each origin forwards only its own explicit allowlist of request headers. The supplier routes
// need what the Supplier Kit reads (SUPPLIER_FORWARDED_HEADERS); the verifier uses the Buyer
// Desk's /api allowlist unchanged.
import { scrubbed, scrubbedWith, type ServiceBinding } from "../buyer/src/server/forward";

export type OriginEnv = { SUPPLIER_KIT?: ServiceBinding; RECEIPTS?: ServiceBinding };
export type OriginContext = { request: Request; env: OriginEnv };
type Route = { path: RegExp; methods: readonly string[] };
export type Forwarding = {
  binding: keyof OriginEnv;
  service: string;
  routes: readonly Route[];
  /** The request as the Worker sees it (allowlisted headers only, the body's exact bytes). */
  scrub: (request: Request) => Promise<Request>;
};

/**
 * Request headers forwarded to the Supplier Kit; anything else (credentials, cookies, MCP
 * headers) is dropped. Every header services/supplier-kit reads:
 * - RFC 9421 admission with the Web Bot Auth profile (draft-ietf-webbotauth-httpsig-protocol-01;
 *   src/web-bot-auth/verify.ts, message.ts): `signature`, `signature-input`, `signature-agent`,
 *   `content-digest`, and each signed header component. The buyer signs `@method`,
 *   `@authority`, `@path`, `content-digest`, `signature-agent` and, on UCP checkout writes,
 *   `idempotency-key` (src/web-bot-auth/signer.ts); the derived components come from the URL,
 *   which passes unchanged. A signature covering a header not listed here fails closed
 *   (the verifier finds the component missing).
 * - UCP 2026-08-25 REST binding (src/ucp/checkout.ts): `ucp-agent`, `request-id` and, on
 *   writes, `idempotency-key`.
 * - `spendwrit-demo-test` (src/demo-tests.ts): counts only when the buyer's signature covers it.
 * - Bodies: `content-type`; content negotiation: `accept`, `accept-language`; `user-agent`.
 */
export const SUPPLIER_FORWARDED_HEADERS = [
  "accept", "accept-language", "content-type", "user-agent",
  "signature", "signature-input", "signature-agent", "content-digest",
  "ucp-agent", "request-id", "idempotency-key", "spendwrit-demo-test",
] as const;

/**
 * Supplier storefront origins: the Supplier Kit's public facts, signed quotes and UCP
 * 2026-08-25 checkout (services/supplier-kit/src/router.ts). The storefront's agents only
 * read (/api/catalogue, /api/supplier); quote and checkout writes come from the buyer's
 * back end, signed, and the Supplier Kit admits or refuses them.
 */
export const SUPPLIER: Forwarding = {
  binding: "SUPPLIER_KIT",
  service: "Supplier Kit",
  routes: [
    { path: /^\/\.well-known\/(ucp|agentfacts\.json)$/, methods: ["GET"] },
    { path: /^\/api\/(catalogue|supplier)$/, methods: ["GET"] },
    { path: /^\/api\/quotes(\/counter)?$/, methods: ["POST"] },
    { path: /^\/api\/payout-details$/, methods: ["POST"] },
    { path: /^\/ucp\/v1\/checkout-sessions$/, methods: ["POST"] },
    { path: /^\/ucp\/v1\/checkout-sessions\/[^/]+$/, methods: ["GET", "PUT"] },
    { path: /^\/ucp\/v1\/checkout-sessions\/[^/]+\/(complete|cancel)$/, methods: ["POST"] },
  ],
  scrub: (request) => scrubbedWith(request, SUPPLIER_FORWARDED_HEADERS),
};

/** Verifier origin: read-only receipt export from the authority (OpenAPI getReceipt, exportChain). */
export const VERIFIER: Forwarding = {
  binding: "RECEIPTS",
  service: "Receipts service",
  routes: [{ path: /^\/api\/receipts\/[^/]+$/, methods: ["GET"] }], // /api/receipts/chain and /api/receipts/{receipt_id}
  scrub: scrubbed,
};

/** RFC 9457 problem details; never echoes the request. */
export function problem(status: number, title: string, detail: string, headers: Record<string, string> = {}): Response {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return new Response(JSON.stringify({ type: `https://spendwrit.dev/problems/${slug}`, title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json", "cache-control": "no-store", ...headers },
  });
}

/** The Pages Function handler for one origin's forwarded routes. */
export function forwarder(f: Forwarding): (context: OriginContext) => Promise<Response> {
  return async ({ request, env }) => {
    const path = new URL(request.url).pathname;
    const route = f.routes.find((r) => r.path.test(path));
    if (!route) return problem(404, "Not found", "This SpendWrit sandbox origin has no such endpoint.");
    if (!route.methods.includes(request.method)) {
      return problem(405, "Method not allowed", `Allowed: ${route.methods.join(", ")}.`, { allow: route.methods.join(", ") });
    }
    const binding = env[f.binding];
    if (!binding) {
      return problem(503, `${f.service} not connected yet`, `This SpendWrit sandbox endpoint is a skeleton; the ${f.service} is not bound yet. Nothing was recorded.`);
    }
    return binding.fetch(await f.scrub(request));
  };
}

export const supplierForward = forwarder(SUPPLIER);
export const verifierForward = forwarder(VERIFIER);
