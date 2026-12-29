/**
 * JSON and RFC 9457 problem responses (contracts schemas/api-error.json). Problems never carry
 * secrets, keys or stack traces. Business endpoints send no CORS headers (same origin only).
 */
import type { ApiError, ReasonCode, RequestId } from "@spendwrit/contracts";
import { RETRY_AFTER_SECONDS } from "./rate-limit.js";

const BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...BASE_HEADERS, ...extra } });
}

/**
 * Problem kinds. The contract's reason-code catalogue has no code yet for a malformed request, a
 * missing session, a wrong role, too many requests or an unknown resource, so those use the nearest existing code
 * and a precise `type` URI; proposal P3 in the PR asks for dedicated codes (docs/CONTRACT_CHANGES.md
 * is the coordinator's to update).
 */
export const PROBLEMS = {
  invalidRequest: { status: 400, slug: "invalid-request", title: "The request does not match the authority API", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  idempotencyKeyMissing: { status: 400, slug: "idempotency-key-required", title: "Idempotency-Key must be the request ID (UUID v4) shown in the write dialog", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  sessionRequired: { status: 401, slug: "session-required", title: "A persona session is required", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  roleNotAllowed: { status: 403, slug: "role-not-allowed", title: "This persona may not make this request (separation of duties)", reason_code: "SOD_RECEIVER_CONFLICT" },
  notFound: { status: 404, slug: "not-found", title: "No such resource", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  idempotencyKeyReused: { status: 409, slug: "idempotency-key-reused", title: "This request ID was already used for a different request", reason_code: "IDEMPOTENCY_KEY_REUSED" },
  quoteRoundRefused: { status: 409, slug: "quote-round-refused", title: "Quotes cannot be requested for this requisition now", reason_code: "QUOTE_REQUEST_DENIED" },
  approvalRefused: { status: 409, slug: "approval-refused", title: "This card can't be decided that way now", reason_code: "PRICE_RISE_RECONFIRM" },
  notPaid: { status: 409, slug: "not-paid", title: "This purchase is not paid, so its goods can't be confirmed", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  goodsAlreadyReceived: { status: 409, slug: "goods-already-received", title: "The goods of this purchase were already confirmed as received", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  stepUpRequired: { status: 403, slug: "step-up-required", title: "This approval needs the owner's passkey", reason_code: "STEP_UP_PASSKEY_REQUIRED" },
  passkeyNotRegistered: { status: 409, slug: "passkey-not-registered", title: "This passkey was not registered", reason_code: "STEP_UP_PASSKEY_REQUIRED" },
  demoTestRefused: { status: 409, slug: "demo-test-refused", title: "This test can't run now; nothing was created", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  policyInputRejected: { status: 422, slug: "policy-input-rejected", title: "The policy engine refused this request; nothing was created", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  misconfigured: { status: 503, slug: "authority-misconfigured", title: "The authority is not configured on this deployment", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  rateLimited: { status: 429, slug: "rate-limited", title: "Too many requests in the last minute; wait a minute and try again", reason_code: "RECEIPT_REQUEST_MISMATCH" },
  suppliersUnavailable: { status: 503, slug: "suppliers-unavailable", title: "No supplier client is configured on this deployment", reason_code: "QUOTE_REQUEST_DENIED" }
} as const satisfies Record<string, { status: number; slug: string; title: string; reason_code: ReasonCode }>;

export type ProblemKind = keyof typeof PROBLEMS;

export function problem(kind: ProblemKind, options: { detail?: string; request_id?: RequestId; reason_code?: ReasonCode } = {}): Response {
  const p = PROBLEMS[kind];
  const body: ApiError = {
    type: `https://spendwrit.dev/problems/${p.slug}`,
    title: p.title,
    status: p.status,
    reason_code: options.reason_code ?? p.reason_code
  };
  if (options.detail !== undefined) {
    body.detail = options.detail.slice(0, 1000);
  }
  if (options.request_id !== undefined) {
    body.request_id = options.request_id;
  }
  return new Response(JSON.stringify(body), { status: p.status, headers: { "content-type": "application/problem+json", ...BASE_HEADERS, ...(p.status === 429 ? { "retry-after": String(RETRY_AFTER_SECONDS) } : {}) } });
}

/** A failure the router turns into a problem response. */
export class ProblemError extends Error {
  constructor(
    readonly kind: ProblemKind,
    readonly options: { detail?: string; request_id?: RequestId; reason_code?: ReasonCode } = {}
  ) {
    super(options.detail ?? kind);
  }
}
