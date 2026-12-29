/**
 * HTTP routing for the authority API (contracts openapi/authority.yaml, operations implemented on
 * Day 4: createRequisition, requestQuotes, getDecision, getRequestStatus). Served same-origin at
 * /api/* through the buyer's Pages Functions and a service binding (spike S3).
 *
 * Payments (WS5, ../payments): POST /api/stripe/issuing-authorization is routed before the session
 * check (Stripe has no session; its Stripe-Signature authenticates it), GET/POST /api/kill-switch
 * after it.
 *
 * Persona switch (persona-switch.ts): GET/POST /api/session and POST /api/session/reset are routed
 * before the session check too, since they are what issues the session.
 *
 * Receipts (receipt-routes.ts): GET /api/receipts/{id}, GET /api/receipts/chain and
 * GET /.well-known/jwks.json, also before it: the chain export and the public keys need no session.
 *
 * Slack (slack.ts): POST /api/slack/interactions, also before it: Slack's signature authenticates it.
 *
 * MCP (WS8, ../mcp): POST /mcp is the read-only MCP 2026-07-28 server; it checks Origin and the
 * MCP headers itself and reads the persona session only for tools/call.
 *
 * Passkeys (passkeys.ts): GET /api/passkeys/challenge and POST /api/passkeys register the owner's own
 * device; GET /api/approvals/{id}/step-up-challenge asks it about one card.
 */
import { IDEMPOTENCY_HEADER } from "@spendwrit/contracts";
import type { Approvals } from "./approvals.js";
import type { Checkout } from "./checkout.js";
import { DEMO_TEST_HEADER } from "./demo-tests.js";
import type { McpServer } from "../mcp/src/server.js";
import type { GoodsReceipts } from "./goods.js";
import type { Passkeys } from "./passkeys.js";
import type { Payments } from "../payments/src/index.js";
import { json, problem, ProblemError } from "./http.js";
import { REQUEST_ID_PATTERN } from "./ids.js";
import { demoRun, type AuthorityService } from "./service.js";
import type { PersonaSwitch } from "./persona-switch.js";
import { QBO_CALLBACK_PATH, QBO_CONNECT_PATH, type QuickBooks } from "./quickbooks.js";
import type { ReceiptRoutes } from "./receipt-routes.js";
import type { PersonaResolver } from "./session.js";
import { SLACK_PATH, type SlackApprovals } from "./slack.js";

const MAX_BODY_BYTES = 64 * 1024;

export interface App {
  fetch(request: Request, schedule: (work: Promise<unknown>) => void): Promise<Response>;
}

async function readJson(request: Request, id?: string): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  const request_id = id === undefined ? {} : { request_id: id };
  if (!/^application\/json\b/i.test(type)) {
    throw new ProblemError("invalidRequest", { ...request_id, detail: "Content-Type must be application/json" });
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new ProblemError("invalidRequest", { ...request_id, detail: "body too large" });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProblemError("invalidRequest", { ...request_id, detail: "body is not valid JSON" });
  }
}

function idempotencyKey(request: Request): string {
  const key = request.headers.get(IDEMPOTENCY_HEADER);
  if (key === null || !REQUEST_ID_PATTERN.test(key)) {
    throw new ProblemError("idempotencyKeyMissing");
  }
  return key;
}

export function createApp(service: AuthorityService, sessions: PersonaResolver, payments: Payments | null = null, personaSwitch: PersonaSwitch | null = null, mcp: McpServer | null = null, receiptRoutes: ReceiptRoutes | null = null, approvals: Approvals | null = null, checkout: Checkout | null = null, slack: SlackApprovals | null = null, quickbooks: QuickBooks | null = null, goods: GoodsReceipts | null = null, passkeys: Passkeys | null = null): App {
  const inner = route(service, sessions, payments, personaSwitch, mcp, receiptRoutes, approvals, checkout, slack, quickbooks, goods, passkeys);
  if (!payments) return inner;
  return {
    // Every response names the card network (SpendWrit-Card-Network, and the label "Simulated card
    // network" in simulated mode), so clients can label cards and authorizations without guessing.
    async fetch(request, schedule) {
      const response = await inner.fetch(request, schedule);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(payments.networkHeaders())) headers.set(name, value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
  };
}

function route(service: AuthorityService, sessions: PersonaResolver, payments: Payments | null, personaSwitch: PersonaSwitch | null, mcp: McpServer | null, receiptRoutes: ReceiptRoutes | null, approvals: Approvals | null, checkout: Checkout | null, slack: SlackApprovals | null, quickbooks: QuickBooks | null, goods: GoodsReceipts | null, passkeys: Passkeys | null): App {
  // Goods confirmations keep their request IDs in a table of their own, so every other write asks here first.
  const writeKey = async (request: Request): Promise<string> => {
    const key = idempotencyKey(request);
    if (await goods?.used(key)) throw new ProblemError("idempotencyKeyReused", { request_id: key, detail: "Use a new request ID for a different request; to learn what happened to this one, read its status." });
    return key;
  };
  return {
    async fetch(request, schedule) {
      const url = new URL(request.url);
      const path = url.pathname;
      try {
        if (receiptRoutes?.handles(request)) {
          return await receiptRoutes.fetch(request);
        }
        if (path === "/mcp" && mcp) {
          return await mcp.fetch(request);
        }
        if (quickbooks && request.method === "GET" && path === QBO_CONNECT_PATH) {
          return quickbooks.connect();
        }
        if (quickbooks && request.method === "GET" && path === QBO_CALLBACK_PATH) {
          return await quickbooks.callback(request);
        }
        if (!path.startsWith("/api/")) {
          throw new ProblemError("notFound");
        }
        if (payments?.isWebhook(request)) {
          return await payments.webhook(request, schedule);
        }
        if (personaSwitch?.handles(request)) {
          return await personaSwitch.fetch(request);
        }
        if (path === SLACK_PATH && request.method === "POST") {
          if (!slack) throw new ProblemError("misconfigured", { detail: "Slack is not configured on this deployment. Nothing was decided." });
          return await slack.interaction(request, schedule);
        }
        const persona = await sessions.resolve(request);
        if (!persona) {
          throw new ProblemError("sessionRequired");
        }
        let m: RegExpMatchArray | null;
        if (path === "/api/requisitions" && request.method === "POST") {
          const key = await writeKey(request);
          const result = await service.createRequisition(persona, key, await readJson(request, key), request.headers.get(DEMO_TEST_HEADER));
          return json(result.ack, result.status);
        }
        if ((m = path.match(/^\/api\/requisitions\/([^/]+)\/quote-requests$/)) && request.method === "POST") {
          const key = await writeKey(request);
          const result = await service.requestQuotes(persona, key, decodeURIComponent(m[1]!), await readJson(request, key), schedule);
          return json(result.ack, result.status);
        }
        if ((m = path.match(/^\/api\/requisitions\/([^/]+)\/decision$/)) && request.method === "GET") {
          return json(await service.getDecision(persona, decodeURIComponent(m[1]!)));
        }
        if (goods && (m = path.match(/^\/api\/requisitions\/([^/]+)\/goods-received$/)) && request.method === "POST") {
          const key = idempotencyKey(request);
          const result = await goods.confirm(persona, key, decodeURIComponent(m[1]!), await readJson(request, key));
          return json(result.ack, result.status);
        }
        if (approvals && path === "/api/approvals" && request.method === "GET") {
          return json(await approvals.list(persona, url.searchParams.get("status")));
        }
        if (approvals && (m = path.match(/^\/api\/approvals\/([^/]+)$/)) && request.method === "GET") {
          return json(await approvals.get(persona, decodeURIComponent(m[1]!)));
        }
        if (approvals && passkeys && (m = path.match(/^\/api\/approvals\/([^/]+)\/step-up-challenge$/)) && request.method === "GET") {
          return json(await approvals.stepUpChallenge(persona, decodeURIComponent(m[1]!)));
        }
        // Like POST /api/session, not a write under a request ID: the one-time challenge plays that part, and nothing is bought or approved.
        if (passkeys && path === "/api/passkeys/challenge" && request.method === "GET") {
          return json(await passkeys.startRegistration(persona));
        }
        if (passkeys && path === "/api/passkeys" && request.method === "POST") {
          return json(await passkeys.register(persona, await readJson(request)), 201);
        }
        if (approvals && (m = path.match(/^\/api\/approvals\/([^/]+)\/decision$/)) && request.method === "POST") {
          const key = await writeKey(request);
          const result = await approvals.decide(persona, key, decodeURIComponent(m[1]!), await readJson(request, key));
          // On a replay too: if the first answer's background work never ran, this starts it. It starts once.
          if (checkout && result.ack.state === "approved" && result.ack.requisition_id) schedule(checkout.start(result.ack.requisition_id));
          if (slack) schedule(slack.sync(decodeURIComponent(m[1]!)));
          return json(result.ack, result.status);
        }
        if (path === "/api/kill-switch" && payments) {
          if (request.method === "GET") {
            return json(await payments.killSwitch.state(persona));
          }
          if (request.method === "POST") {
            const key = await writeKey(request);
            const result = await payments.killSwitch.set(persona, key, await readJson(request, key));
            return json(result.ack, result.status);
          }
        }
        if ((m = path.match(/^\/api\/requests\/([^/]+)\/status$/)) && request.method === "GET") {
          const status = await service.getStatus(persona, decodeURIComponent(m[1]!));
          // Approved, but its background work never ran: pick it up, for a reader in the same demo run. It starts once.
          if (checkout && status.state === "approved" && status.requisition_id) schedule(checkout.start(status.requisition_id, demoRun(persona)));
          // The same for an award within the requester's limit, which waits for nobody.
          if (checkout && status.state === "awarded" && status.outcome === "APPROVE_WITHIN_LIMIT" && status.requisition_id) schedule(checkout.start(status.requisition_id, demoRun(persona)));
          // Paid, but not in QuickBooks yet: the first try died or failed. Each purchase is entered once.
          if (quickbooks && (status.state === "paid" || status.state === "goods_received") && status.requisition_id) schedule(quickbooks.sync(status.requisition_id, demoRun(persona)));
          return json(status);
        }
        if ((m = path.match(/^\/api\/requests\/([^/]+)\/purchase$/)) && request.method === "GET") {
          return json(await service.getPurchase(persona, decodeURIComponent(m[1]!)));
        }
        throw new ProblemError("notFound");
      } catch (error) {
        if (error instanceof ProblemError) {
          return problem(error.kind, error.options);
        }
        // Never leak internals. The write may or may not have committed: the client reads status.
        console.error("authority: unhandled error", (error as Error)?.message);
        return new Response(JSON.stringify({ type: "https://spendwrit.dev/problems/internal", title: "The authority could not complete this request; check the request status before trying anything again", status: 500, reason_code: "OUTCOME_UNKNOWN" }), {
          status: 500,
          headers: { "content-type": "application/problem+json", "cache-control": "no-store" }
        });
      }
    }
  };
}
