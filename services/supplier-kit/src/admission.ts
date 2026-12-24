/**
 * Admission step for buyer back-end requests: `POST /api/quotes` and every UCP checkout write.
 * RFC 9421 HTTP Message Signatures with the Web Bot Auth profile
 * (draft-ietf-webbotauth-httpsig-protocol-01), Ed25519 keys from the buyer's key directory at
 * /.well-known/http-message-signatures-directory. See web-bot-auth/verify.ts for every check.
 * Admission says who is asking; it grants no authority.
 *
 * Checkout writes must also cover `idempotency-key`, so a captured signature cannot be moved to
 * another operation key.
 *
 * ADMISSION = "mock-allow-unsigned" turns the check off; only the local tests set it and no
 * wrangler config does.
 */
import type { KeyDirectoryCache } from "./web-bot-auth/directory.js";
import { verifyRequest, type AdmissionCode, type NonceClaimer } from "./web-bot-auth/verify.js";

/** `agentOrigin`: origin of the verified Signature-Agent (absent only under the test bypass). */
export type AdmissionResult = { allowed: true; keyid?: string; agentOrigin?: string } | { allowed: false; code: AdmissionCode; detail: string };
export type AdmissionCheck = (request: Request) => Promise<AdmissionResult>;

export const MOCK_ALLOW_UNSIGNED = "mock-allow-unsigned";

export interface WebBotAuthAdmissionOptions {
  trustedAgents: readonly string[];
  directory: KeyDirectoryCache;
  nonces: NonceClaimer;
  now: () => number;
}

export function webBotAuthAdmission(options: WebBotAuthAdmissionOptions): AdmissionCheck {
  return async (request) => {
    const path = new URL(request.url).pathname;
    const extraRequired = path.startsWith("/ucp/") ? ["idempotency-key"] : [];
    const result = await verifyRequest(request, { ...options, extraRequired });
    return result.ok ? { allowed: true, keyid: result.keyid, agentOrigin: new URL(result.agent).origin } : { allowed: false, code: result.code, detail: result.detail };
  };
}

/** The test-only bypass, or the real check. */
export function admissionFor(mode: unknown, options: WebBotAuthAdmissionOptions): AdmissionCheck {
  if (mode === MOCK_ALLOW_UNSIGNED) return async () => ({ allowed: true });
  return webBotAuthAdmission(options);
}

/** HTTP status for a refusal: 503 when the buyer's key directory could not be read, else 401. */
export function admissionStatus(code: AdmissionCode): 401 | 503 {
  return code === "directory_unavailable" ? 503 : 401;
}
