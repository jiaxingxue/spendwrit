/**
 * HTTP routes of one Supplier Kit Worker. Paths are on the supplier origin (the supplier Pages
 * site forwards /api/*, /ucp/* and the .well-known files to this Worker; TODO(build plan Day 4)).
 *
 *   GET  /.well-known/ucp                         UCP 2026-08-25 business profile
 *   GET  /.well-known/jwks.json                   supplier ES256 public key (quotes, checkouts)
 *   GET  /.well-known/agentfacts.json             who the supplier is, signed for 24 hours
 *   GET  /api/catalogue                           public synthetic catalogue (storefront Q&A)
 *   GET  /api/supplier                            public supplier facts (merchant, payout ref)
 *   POST /api/quotes                              signed quote (RFC 9421 admission first)
 *   POST /api/quotes/counter                      the one counter-offer on a quote (same admission)
 *   POST /api/payout-details                      where to pay this supplier, signed (same admission)
 *   POST /ucp/v1/checkout-sessions                create
 *   GET  /ucp/v1/checkout-sessions/{id}           get
 *   PUT  /ucp/v1/checkout-sessions/{id}           update
 *   POST /ucp/v1/checkout-sessions/{id}/complete  complete (AP2 mandate check, then authorize)
 *   POST /ucp/v1/checkout-sessions/{id}/cancel    cancel
 *
 * Not built: the ACP 2026-04-17 checkout binding on Supplier B.
 */
import type { ApiError, QuoteRequest } from "@spendwrit/contracts";
import { admissionStatus } from "./admission.js";
import { signedAgentFacts } from "./agentfacts.js";
import { publicCatalogue } from "./catalogue.js";
import { forDemoTest } from "./demo-tests.js";
import type { KitDeps } from "./deps.js";
import { publicJwks } from "./keys.js";
import { DEFAULT_TIMEOUT_MS } from "./misbehaviour.js";
import { parsePayoutRead, payoutNow, signedPayoutDetails } from "./payout.js";
import { buildSignedQuote, counterSignedQuote, parseCounterOffer, parseQuoteRequest, QuoteRequestError, type CounterOfferBody } from "./quotes.js";
import { handleCheckout } from "./ucp/checkout.js";
import { businessProfile, UCP_BASE_PATH } from "./ucp/profile.js";

const PUBLIC_FILE_HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=300" };
const NO_STORE = { "content-type": "application/json", "cache-control": "no-store" };

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function problem(status: number, title: string, reason_code: ApiError["reason_code"], detail: string, typeSlug: string = slug(title)): Response {
  const body: ApiError = { type: `https://spendwrit.dev/problems/${typeSlug}`, title, status, detail, reason_code };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/problem+json", "cache-control": "no-store" } });
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: NO_STORE });
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405, headers: { ...NO_STORE, allow } });
}

async function quotes(base: KitDeps, request: Request, kind: "quote" | "counter"): Promise<Response> {
  const admission = await base.admission(request);
  // RFC 9421 admission refusal: the specific check is in `type` (…/problems/admission-<code>) and leads `detail`.
  if (!admission.allowed) return problem(admissionStatus(admission.code), "Quote request denied", "QUOTE_REQUEST_DENIED", `${admission.code}: ${admission.detail}`, `admission-${slug(admission.code)}`);
  const deps = forDemoTest(base, request, kind === "quote" ? "quote" : null);
  if (!deps) return problem(422, "Quote request denied", "QUOTE_REQUEST_DENIED", "this supplier runs no such test here");
  let raw: unknown;
  try {
    raw = JSON.parse(await request.text());
  } catch {
    return problem(400, "Quote request denied", "QUOTE_REQUEST_DENIED", "body is not JSON");
  }
  try {
    const body = kind === "quote" ? parseQuoteRequest(raw, deps.config) : parseCounterOffer(raw, deps.config);
    // The signed identity and the body must name the same buyer.
    if (admission.agentOrigin !== undefined && body.buyer.origin !== admission.agentOrigin) return problem(401, "Quote request denied", "QUOTE_REQUEST_DENIED", "signature_agent_untrusted: body.buyer.origin differs from the Signature-Agent", "admission-signature-agent-untrusted");
    // Misbehaviour (Supplier C): answer after the buyer's reply window has passed.
    if (deps.misbehaviour.has("timeout")) await deps.sleep(deps.timeoutMs || DEFAULT_TIMEOUT_MS);
    const ctx = { config: deps.config, signer: deps.signer, misbehaviour: deps.misbehaviour, now: deps.now(), newId: deps.newId };
    const quote = kind === "quote" ? await buildSignedQuote(body as QuoteRequest["body"], ctx) : await counterSignedQuote(body as CounterOfferBody, ctx);
    return new Response(JSON.stringify(quote), { status: 200, headers: NO_STORE });
  } catch (err) {
    if (err instanceof QuoteRequestError) return problem(422, "Quote request denied", "QUOTE_REQUEST_DENIED", err.message);
    throw err;
  }
}

async function payoutDetails(base: KitDeps, request: Request): Promise<Response> {
  const admission = await base.admission(request);
  if (!admission.allowed) return problem(admissionStatus(admission.code), "Payout details denied", "QUOTE_REQUEST_DENIED", `${admission.code}: ${admission.detail}`, `admission-${slug(admission.code)}`);
  const deps = forDemoTest(base, request, "payout");
  if (!deps) return problem(422, "Payout details denied", "QUOTE_REQUEST_DENIED", "this supplier runs no such test here");
  const asked = parsePayoutRead(await request.json().catch(() => null), deps.config);
  if (!asked) return problem(422, "Payout details denied", "QUOTE_REQUEST_DENIED", "the body must name the buyer, this supplier and one read_id");
  if (admission.agentOrigin !== undefined && asked.buyer_origin !== admission.agentOrigin) return problem(401, "Payout details denied", "QUOTE_REQUEST_DENIED", "signature_agent_untrusted: buyer.origin differs from the Signature-Agent", "admission-signature-agent-untrusted");
  return new Response(JSON.stringify(await signedPayoutDetails(deps.config, deps.signer, deps.misbehaviour, asked.read_id, deps.now())), { status: 200, headers: NO_STORE });
}

function supplierFacts(deps: KitDeps) {
  return {
    supplier: deps.config.supplier,
    merchant: { merchant_id: deps.config.supplier.merchant_id, ...deps.config.merchant },
    payout: { ...payoutNow(deps.config, deps.misbehaviour) },
    ucp_profile: `${deps.config.supplier.origin}/.well-known/ucp`,
    notice: "Synthetic supplier for the SpendWrit sandbox. Not a real company; no real money.",
    synthetic: true
  };
}

export async function route(deps: KitDeps, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/.well-known/ucp") return method === "GET" ? new Response(JSON.stringify(businessProfile(deps.config, publicJwks(deps.signer).keys, deps.expectedIssuer)), { headers: PUBLIC_FILE_HEADERS }) : methodNotAllowed("GET");
  if (path === "/.well-known/jwks.json") return method === "GET" ? new Response(JSON.stringify(publicJwks(deps.signer)), { headers: PUBLIC_FILE_HEADERS }) : methodNotAllowed("GET");
  if (path === "/.well-known/agentfacts.json") return method === "GET" ? new Response(JSON.stringify(await signedAgentFacts(deps.config, deps.signer, deps.now())), { headers: PUBLIC_FILE_HEADERS }) : methodNotAllowed("GET");
  if (path === "/api/catalogue") return method === "GET" ? new Response(JSON.stringify(publicCatalogue(deps.config)), { headers: NO_STORE }) : methodNotAllowed("GET");
  if (path === "/api/supplier") return method === "GET" ? new Response(JSON.stringify(supplierFacts(deps)), { headers: NO_STORE }) : methodNotAllowed("GET");
  if (path === "/api/quotes") return method === "POST" ? quotes(deps, request, "quote") : methodNotAllowed("POST");
  if (path === "/api/quotes/counter") return method === "POST" ? quotes(deps, request, "counter") : methodNotAllowed("POST");

  if (path === "/api/payout-details") return method === "POST" ? payoutDetails(deps, request) : methodNotAllowed("POST");

  const base = `${UCP_BASE_PATH}/checkout-sessions`;
  if (path === base) return method === "POST" ? handleCheckout(deps, "create", request) : methodNotAllowed("POST");
  if (path.startsWith(`${base}/`)) {
    const parts = path.slice(base.length + 1).split("/");
    const [id, action, ...rest] = parts;
    if (!id || rest.length > 0) return notFound();
    if (action === undefined) {
      if (method === "GET") return handleCheckout(deps, "get", request, id);
      if (method === "PUT") return handleCheckout(deps, "update", request, id);
      return methodNotAllowed("GET, PUT");
    }
    if (action === "complete" || action === "cancel") return method === "POST" ? handleCheckout(deps, action, request, id) : methodNotAllowed("POST");
  }
  return notFound();
}
