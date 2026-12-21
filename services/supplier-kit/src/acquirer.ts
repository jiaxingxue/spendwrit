/**
 * Supplier → sim-acquirer (build plan v3 §2.1 "WS6 → WS5"): the authorize request carries the
 * card reference, amount in minor units, merchant data and mandate ID
 * (contracts schemas/authorize-request.json). The acquiring leg is simulated.
 *
 * Day 3 runs on mocks only: `SimAcquirerPort` is the interface, `ServiceBindingSimAcquirer` the
 * Worker-to-Worker client for when WS5's sim-acquirer exists, and tests supply their own mock.
 * Contracts 1.0.0 define no authorize *response*; `AuthorizeResult` below is this Worker's local
 * reading of it (proposal in the WS6 report).
 * TODO(build plan Day 9, WS5/WS6): wire the live spendwrit-sim-acquirer and its response contract.
 */
import type { AuthorizeRequest } from "@spendwrit/contracts";

export type AuthorizeResult =
  | { status: "approved"; authorization_ref: string }
  | { status: "declined"; authorization_ref?: string; reason_code?: string }
  /** Timeout, transport error or an answer we can't read: never treated as approved. */
  | { status: "unknown"; detail: string };

export interface SimAcquirerPort {
  authorize(request: AuthorizeRequest): Promise<AuthorizeResult>;
}

/** The part of a Worker service binding this client uses. */
export interface FetcherLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const AUTH_REF = /^iauth_[A-Za-z0-9_]{4,64}$/;

/** Read an acquirer answer strictly; anything unexpected becomes "unknown" (never approved). */
export function parseAuthorizeResult(status: number, body: unknown): AuthorizeResult {
  if (typeof body !== "object" || body === null) return { status: "unknown", detail: `sim-acquirer answered ${status} without a JSON object` };
  const b = body as Record<string, unknown>;
  if (status === 200 && b.status === "approved" && typeof b.authorization_ref === "string" && AUTH_REF.test(b.authorization_ref)) return { status: "approved", authorization_ref: b.authorization_ref };
  if (b.status === "declined") {
    return {
      status: "declined",
      ...(typeof b.authorization_ref === "string" && AUTH_REF.test(b.authorization_ref) ? { authorization_ref: b.authorization_ref } : {}),
      ...(typeof b.reason_code === "string" ? { reason_code: b.reason_code } : {})
    };
  }
  return { status: "unknown", detail: `sim-acquirer answered ${status} with an unreadable result` };
}

export class ServiceBindingSimAcquirer implements SimAcquirerPort {
  constructor(
    private readonly binding: FetcherLike,
    private readonly timeoutMs = 10_000
  ) {}

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    try {
      const response = await this.binding.fetch("https://sim-acquirer/authorize", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": request.idempotency_key },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return parseAuthorizeResult(response.status, body);
    } catch (err) {
      return { status: "unknown", detail: `sim-acquirer call failed: ${err instanceof Error ? err.name : "error"}` };
    }
  }
}
