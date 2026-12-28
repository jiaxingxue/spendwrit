/**
 * UCP 2026-08-25 checkout server (REST binding): create, get, update, complete, cancel, with
 * the AP2 Mandates extension always active (design v3 §2.3 steps 7–8).
 *
 * - Prices, totals and line items come only from the catalogue; the caller's prices are ignored.
 * - Every checkout response carries `ap2.merchant_authorization` (signCheckout, detached ES256
 *   over JCS of the checkout without ap2).
 * - Complete runs `verifyCompleteRequest` from @spendwrit/mandates against the checkout this
 *   supplier holds, with the nonce ledger (required) and `consumeNonce: false`: the WS5 webhook is
 *   the single consume point, so a read-only check here still rejects any consumed nonce. Only
 *   then is the sim-acquirer asked to authorize the signed total.
 * - Writes need `Idempotency-Key` (UUID); a replay with the same body returns the first answer,
 *   a different body under the same key is refused.
 */
import { type AuthorizeRequest, type UcpCheckout, type UcpLineItem, type UcpTotal } from "@spendwrit/contracts";
import { parseStrictJson, sha256B64u, signCheckout, verifyCompleteRequest } from "@spendwrit/mandates";
import { applyBasisPoints, checkoutUnitPrice, findSku } from "../catalogue.js";
import { admissionStatus } from "../admission.js";
import type { KitDeps } from "../deps.js";
import { publicJwks } from "../keys.js";
import { forDemoTest } from "../demo-tests.js";
import { OVERCHARGE_MINOR, RAISE_PRICE_BP } from "../misbehaviour.js";
import type { SessionRecord, StoredResponse } from "../store.js";
import { ap2ErrorCode, errorMessage, errorResponse, type UcpMessage } from "./errors.js";
import { responseEnvelope } from "./profile.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UCP_AGENT = /^profile="https:\/\/[^"\s]+"/;
const CARD_REF = /^ic_[A-Za-z0-9_]{6,64}$/;
const CLOSED_MANDATE_ID = /^mdc_[A-Za-z0-9_-]{4,64}$/;
const INSTRUMENT_ID = /^instr_[A-Za-z0-9_]{1,64}$/;
const SESSION_ID = /^chk_[A-Za-z0-9_-]{4,64}$/;
const MAX_LINES = 50;
const MAX_BODY_BYTES = 64 * 1024;

export type CheckoutOp = "create" | "get" | "update" | "complete" | "cancel";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

function fail(status: number, code: string, content: string, severity: "recoverable" | "unrecoverable" = "unrecoverable"): Response {
  return json(status, errorResponse([errorMessage(code, content, severity)]));
}

// ---------------------------------------------------------------- building checkouts

class LineError extends Error {
  constructor(
    message: string,
    readonly path: string
  ) {
    super(message);
  }
}

/** Parse requested lines (`line_items[].item.id`, `quantity`); everything else the caller sent is ignored. */
function requestedLines(body: Record<string, unknown>): { sku: string; quantity: number; id?: string }[] {
  const raw = body.line_items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINES) throw new LineError(`line_items must hold 1 to ${MAX_LINES} entries`, "$.line_items");
  return raw.map((entry, i) => {
    const path = `$.line_items[${i}]`;
    if (!isRecord(entry) || !isRecord(entry.item) || typeof entry.item.id !== "string") throw new LineError("line item needs item.id", path);
    if (typeof entry.quantity !== "number" || !Number.isSafeInteger(entry.quantity) || entry.quantity < 1 || entry.quantity > 10000) throw new LineError("quantity must be an integer from 1 to 10000", `${path}.quantity`);
    return { sku: entry.item.id, quantity: entry.quantity };
  });
}

/** Price the lines from the catalogue (volume rules; Supplier C raise_price adds 5%). */
function priceLines(deps: KitDeps, lines: { sku: string; quantity: number }[]): { lineItems: UcpLineItem[]; subtotal: number } {
  const lineItems: UcpLineItem[] = [];
  let subtotal = 0;
  lines.forEach((line, i) => {
    const item = findSku(deps.config, line.sku);
    if (!item) throw new LineError(`item ${JSON.stringify(line.sku)} is not in this supplier's catalogue`, `$.line_items[${i}].item.id`);
    let price = checkoutUnitPrice(deps.config, item, line.quantity);
    // Misbehaviour (Supplier C): the price rises after approval; the authority must catch it.
    if (deps.misbehaviour.has("raise_price")) price = applyBasisPoints(price, RAISE_PRICE_BP);
    const lineTotal = price * line.quantity;
    if (!Number.isSafeInteger(lineTotal)) throw new LineError("line total overflow", `$.line_items[${i}]`);
    subtotal += lineTotal;
    const totals: UcpTotal[] = [
      { type: "subtotal", amount: lineTotal },
      { type: "total", amount: lineTotal }
    ];
    lineItems.push({ id: `li_${i + 1}`, item: { id: item.sku, title: item.title, price }, quantity: line.quantity, totals });
  });
  if (!Number.isSafeInteger(subtotal)) throw new LineError("total overflow", "$.line_items");
  return { lineItems, subtotal };
}

/** The checkout body without ap2 (what gets signed). Shipping and tax are zero in the sandbox. */
function unsignedCheckout(deps: KitDeps, id: string, status: UcpCheckout["status"], lineItems: UcpLineItem[], subtotal: number, expiresAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ucp: responseEnvelope(deps.config, deps.expectedIssuer),
    id,
    status,
    currency: deps.config.currency,
    line_items: lineItems,
    totals: [
      { type: "subtotal", amount: subtotal },
      { type: "tax", amount: 0 },
      { type: "total", amount: subtotal }
    ],
    links: [{ type: "terms_of_service", url: `${deps.config.supplier.origin}/terms` }],
    expires_at: expiresAt,
    ...extra
  };
}

function sign(deps: KitDeps, checkout: Record<string, unknown>): Promise<UcpCheckout> {
  const { ap2: _drop, ...rest } = checkout;
  void _drop;
  return signCheckout(rest, { kid: deps.signer.kid, privateKey: deps.signer.privateKey }) as unknown as Promise<UcpCheckout>;
}

/** A checkout response: the stored state plus optional messages, freshly signed as a whole. */
async function checkoutResponse(deps: KitDeps, status: number, checkout: UcpCheckout, messages: UcpMessage[] = []): Promise<StoredResponse> {
  const body = messages.length === 0 ? checkout : await sign(deps, { ...checkout, messages });
  return { status, body };
}

// ---------------------------------------------------------------- request plumbing

interface Parsed {
  body: Record<string, unknown>;
  bodyHash: string;
  idempotencyKey: string;
}

/** Common header checks (UCP REST binding: UCP-Agent, Request-Id; writes: Idempotency-Key). */
function headerProblem(request: Request, write: boolean): Response | undefined {
  // TODO(build plan Day 5, WS6): fetch the UCP-Agent profile and verify its HTTP message signature.
  if (!UCP_AGENT.test(request.headers.get("ucp-agent") ?? "")) return fail(400, "invalid_request", 'UCP-Agent header with profile="https://..." is required');
  if (!UUID.test(request.headers.get("request-id") ?? "")) return fail(400, "invalid_request", "Request-Id header (UUID) is required");
  if (write && !UUID.test(request.headers.get("idempotency-key") ?? "")) return fail(400, "invalid_request", "Idempotency-Key header (UUID) is required");
  return undefined;
}

async function readBody(request: Request): Promise<{ ok: true; parsed: Parsed } | { ok: false; response: Response }> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, response: fail(413, "invalid_request", "request body too large") };
  let body: unknown;
  try {
    // Duplicate member names are refused: one JSON text, one meaning.
    body = text.length === 0 ? {} : parseStrictJson(text);
  } catch {
    return { ok: false, response: fail(400, "invalid_request", "body is not valid JSON (duplicate members are refused)") };
  }
  if (!isRecord(body)) return { ok: false, response: fail(400, "invalid_request", "body must be a JSON object") };
  return { ok: true, parsed: { body, bodyHash: await sha256B64u(text), idempotencyKey: (request.headers.get("idempotency-key") ?? "").toLowerCase() } };
}

/** Run a write once per Idempotency-Key; replays get the stored answer. */
async function idempotent(deps: KitDeps, scope: string, parsed: Parsed, run: () => Promise<StoredResponse>): Promise<Response> {
  const claim = await deps.store.claim(scope, parsed.idempotencyKey, parsed.bodyHash);
  if (claim.state === "replay") return json(claim.response.status, claim.response.body, { "idempotent-replayed": "true" });
  if (claim.state === "conflict") return fail(409, "idempotency_conflict", "this Idempotency-Key was used with a different request body");
  if (claim.state === "in_flight") return fail(409, "request_in_progress", "a request with this Idempotency-Key is still running; check the session with GET", "recoverable");
  let result: StoredResponse;
  try {
    result = await run();
  } catch (err) {
    await deps.store.release(scope, parsed.idempotencyKey);
    throw err;
  }
  await deps.store.finish(scope, parsed.idempotencyKey, result);
  return json(result.status, result.body);
}

// ---------------------------------------------------------------- operations

async function create(deps: KitDeps, parsed: Parsed): Promise<StoredResponse> {
  let priced;
  try {
    priced = priceLines(deps, requestedLines(parsed.body));
  } catch (err) {
    if (err instanceof LineError) return { status: 200, body: errorResponse([errorMessage("item_unavailable", err.message, "unrecoverable", { path: err.path })]) };
    throw err;
  }
  const id = deps.newId("chk");
  const checkout = await sign(deps, unsignedCheckout(deps, id, "ready_for_complete", priced.lineItems, priced.subtotal, iso(deps.now() + deps.config.checkout_ttl_seconds)));
  if (!(await deps.store.create({ checkout, version: 1 }))) throw new Error("checkout id collision");
  return { status: 201, body: checkout };
}

function isExpired(deps: KitDeps, checkout: UcpCheckout): boolean {
  return typeof checkout.expires_at === "string" && Date.parse(checkout.expires_at) <= deps.now() * 1000;
}

async function update(deps: KitDeps, record: SessionRecord, parsed: Parsed): Promise<StoredResponse> {
  const current = record.checkout;
  if (current.status !== "ready_for_complete" && current.status !== "incomplete") {
    // UCP: an update during complete_in_progress leaves the checkout unchanged with a recoverable error.
    return checkoutResponse(deps, 200, current, [errorMessage("invalid_state", `checkout is ${current.status}; update refused`, current.status === "complete_in_progress" ? "recoverable" : "unrecoverable")]);
  }
  if (isExpired(deps, current)) return checkoutResponse(deps, 200, current, [errorMessage("expired", "checkout session has expired", "unrecoverable")]);
  let priced;
  try {
    priced = priceLines(deps, requestedLines(parsed.body));
  } catch (err) {
    if (err instanceof LineError) return checkoutResponse(deps, 200, current, [errorMessage("item_unavailable", err.message, "recoverable", { path: err.path })]);
    throw err;
  }
  const checkout = await sign(deps, unsignedCheckout(deps, current.id, "ready_for_complete", priced.lineItems, priced.subtotal, current.expires_at ?? iso(deps.now() + deps.config.checkout_ttl_seconds)));
  if (!(await deps.store.compareAndSet(record.version, { ...record, checkout, version: record.version + 1 }))) return { status: 409, body: errorResponse([errorMessage("conflict", "checkout changed concurrently; read it again", "recoverable")]) };
  return { status: 200, body: checkout };
}

async function cancel(deps: KitDeps, record: SessionRecord): Promise<StoredResponse> {
  const current = record.checkout;
  if (current.status === "completed" || current.status === "complete_in_progress" || current.status === "canceled") {
    return checkoutResponse(deps, 200, current, [errorMessage("invalid_state", `checkout is ${current.status}; cancel refused`, "unrecoverable")]);
  }
  const checkout = await sign(deps, { ...current, status: "canceled" });
  if (!(await deps.store.compareAndSet(record.version, { ...record, checkout, version: record.version + 1 }))) return { status: 409, body: errorResponse([errorMessage("conflict", "checkout changed concurrently; read it again", "recoverable")]) };
  return { status: 200, body: checkout };
}

/** The one instrument SpendWrit accepts (contracts ucp-payment-handler.json $defs.instrument). */
function instrumentProblem(deps: KitDeps, body: Record<string, unknown>): string | undefined {
  const payment = body.payment;
  if (!isRecord(payment) || !Array.isArray(payment.instruments) || payment.instruments.length !== 1) return "payment.instruments must hold exactly one instrument";
  const instrument: unknown = payment.instruments[0];
  if (!isRecord(instrument)) return "instrument is malformed";
  if (typeof instrument.id !== "string" || !INSTRUMENT_ID.test(instrument.id)) return "instrument id is malformed";
  if (instrument.handler_id !== deps.config.handler_id) return `instrument handler_id must be ${deps.config.handler_id}`;
  if (instrument.type !== "card" || instrument.selected !== true) return "instrument must be a selected card";
  const credential = instrument.credential;
  if (!isRecord(credential) || credential.type !== "spendwrit_issuing_card_ref") return "credential must be a spendwrit_issuing_card_ref";
  const allowed = new Set(["type", "token", "expiry", "mandate_id"]);
  if (Object.keys(credential).some((k) => !allowed.has(k))) return "credential carries members other than a card reference (never a card number)";
  if (typeof credential.token !== "string" || !CARD_REF.test(credential.token)) return "credential token must be a card reference (ic_...)";
  if (typeof credential.mandate_id !== "string" || !CLOSED_MANDATE_ID.test(credential.mandate_id)) return "credential mandate_id must be a closed mandate id (mdc_...)";
  return undefined;
}

async function complete(deps: KitDeps, record: SessionRecord, parsed: Parsed): Promise<StoredResponse> {
  const current = record.checkout;
  if (current.status !== "ready_for_complete") return checkoutResponse(deps, 200, current, [errorMessage("invalid_state", `checkout is ${current.status}; complete refused`, current.status === "complete_in_progress" ? "recoverable" : "unrecoverable")]);
  if (isExpired(deps, current)) return checkoutResponse(deps, 200, current, [errorMessage("expired", "checkout session has expired", "unrecoverable")]);

  const reject = (reason: string, content: string) => checkoutResponse(deps, 200, current, [errorMessage(ap2ErrorCode(reason), content, "unrecoverable", { reason_code: reason })]);
  if (!deps.nonceLedger || !deps.issuerJwks) return reject("MANDATE_SIGNATURE_INVALID", "mandate verification is not configured on this supplier; nothing was charged");

  const verified = await verifyCompleteRequest(parsed.body, {
    issuerJwks: deps.issuerJwks,
    expectedIssuer: deps.expectedIssuer,
    supplierJwks: publicJwks(deps.signer),
    supplierMerchantId: deps.config.supplier.merchant_id,
    supplierOrigin: deps.config.supplier.origin,
    checkout: current,
    now: deps.now(),
    nonceLedger: deps.nonceLedger,
    // The WS5 webhook is the single consume point; this check still refuses a consumed nonce.
    consumeNonce: false
  });
  if (!verified.ok) return reject(verified.reason_code, `mandate rejected (${verified.reason_code}); nothing was charged`);
  const problem = instrumentProblem(deps, parsed.body);
  if (problem) return checkoutResponse(deps, 200, current, [errorMessage("invalid_instrument", problem, "unrecoverable", { path: "$.payment.instruments" })]);
  if (!deps.acquirer) return checkoutResponse(deps, 200, current, [errorMessage("payment_failed", "no acquirer is configured; nothing was charged", "unrecoverable")]);

  // Lock the session before any money moves: one complete per checkout.
  const inProgress = await sign(deps, { ...current, status: "complete_in_progress" });
  const locked: SessionRecord = { ...record, checkout: inProgress, version: record.version + 1 };
  if (!(await deps.store.compareAndSet(record.version, locked))) return { status: 409, body: errorResponse([errorMessage("conflict", "checkout changed concurrently; read it again", "recoverable")]) };

  const credential = ((parsed.body.payment as { instruments: { credential: { token: string; mandate_id: string } }[] }).instruments[0] as { credential: { token: string; mandate_id: string } }).credential;
  const signedTotal = verified.value.signedCheckout.total;
  // Misbehaviour (Supplier C): charge $1 more than the mandate; the WS5 webhook must decline.
  const amountMinor = signedTotal.amount_minor + (deps.misbehaviour.has("overcharge") ? OVERCHARGE_MINOR : 0);
  const authorize: AuthorizeRequest = {
    authorize_id: deps.newId("auz"),
    idempotency_key: parsed.idempotencyKey,
    card_ref: credential.token as AuthorizeRequest["card_ref"],
    amount: { amount_minor: amountMinor, currency: signedTotal.currency },
    merchant: { merchant_id: deps.config.supplier.merchant_id, ...deps.config.merchant },
    mandate_id: credential.mandate_id as AuthorizeRequest["mandate_id"],
    checkout_session_id: current.id,
    requested_at: iso(deps.now()),
    simulated: true,
    synthetic: true
  };
  const result = await deps.acquirer.authorize(authorize);
  const payment: NonNullable<SessionRecord["payment"]> = {
    authorize_id: authorize.authorize_id,
    mandate_id: authorize.mandate_id,
    card_ref: authorize.card_ref,
    amount_minor: amountMinor,
    outcome: result.status,
    ...(result.status !== "unknown" && result.authorization_ref ? { authorization_ref: result.authorization_ref } : {})
  };

  if (result.status === "approved") {
    // Misbehaviour (Supplier C): redeem the same mandate a second time; the nonce ledger must stop it.
    if (deps.misbehaviour.has("redeem_mandate_again")) {
      await deps.acquirer.authorize({ ...authorize, authorize_id: deps.newId("auz"), idempotency_key: crypto.randomUUID(), requested_at: iso(deps.now()) });
    }
    const orderId = deps.newId("ord");
    const done = await sign(deps, { ...current, status: "completed", order: { id: orderId, permalink_url: `${deps.config.supplier.origin}/orders/${orderId}` } });
    await deps.store.compareAndSet(locked.version, { checkout: done, version: locked.version + 1, payment });
    return { status: 200, body: done };
  }
  if (result.status === "declined") {
    // The checkout itself is unchanged; a fresh mandate (and card) is needed to try again.
    const reopened = await sign(deps, { ...current });
    await deps.store.compareAndSet(locked.version, { checkout: reopened, version: locked.version + 1, payment });
    return checkoutResponse(deps, 200, reopened, [errorMessage("payment_failed", `payment declined${result.reason_code ? ` (${result.reason_code})` : ""}; nothing was charged`, "recoverable", result.reason_code ? { reason_code: result.reason_code } : {})]);
  }
  // Outcome unknown: stay complete_in_progress, never retry on our own.
  await deps.store.compareAndSet(locked.version, { checkout: inProgress, version: locked.version + 1, payment });
  return checkoutResponse(deps, 200, inProgress, [{ type: "warning", code: "payment_outcome_unknown", content: "payment outcome unknown; do not resend, read the session with GET", reason_code: "OUTCOME_UNKNOWN" }]);
}

/** Route one UCP checkout request. `id` is the session id for every op except create. */
export async function handleCheckout(base: KitDeps, op: CheckoutOp, request: Request, id?: string): Promise<Response> {
  const write = op !== "get";
  const headers = headerProblem(request, write);
  if (headers) return headers;
  if (write) {
    const admission = await base.admission(request);
    // RFC 9421 admission refusal: the UCP message code is `unauthorized`; the content leads with the admission code.
    if (!admission.allowed) return fail(admissionStatus(admission.code), "unauthorized", `${admission.code}: ${admission.detail}`);
  }
  const deps = write ? forDemoTest(base, request, op === "complete" ? "complete" : null) : base;
  if (!deps) return fail(422, "invalid_request", "this supplier runs no such test here; nothing was charged");
  if (id !== undefined && !SESSION_ID.test(id)) return fail(404, "not_found", "checkout session not found");

  if (op === "get") {
    const record = await deps.store.get(id as string);
    return record ? json(200, record.checkout) : fail(404, "not_found", "checkout session not found");
  }

  const read = await readBody(request);
  if (!read.ok) return read.response;
  const parsed = read.parsed;
  if (op === "create") return idempotent(deps, "create", parsed, () => create(deps, parsed));

  const sessionId = id as string;
  return idempotent(deps, `${op}:${sessionId}`, parsed, async () => {
    const record = await deps.store.get(sessionId);
    if (!record) return { status: 404, body: errorResponse([errorMessage("not_found", "checkout session not found", "unrecoverable")]) };
    if (op === "update") return update(deps, record, parsed);
    if (op === "cancel") return cancel(deps, record);
    return complete(deps, record, parsed);
  });
}
