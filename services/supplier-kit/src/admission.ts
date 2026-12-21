/**
 * Admission step for buyer back-end requests (quotes and UCP checkout writes).
 *
 * TODO(build plan Day 5, WS6): RFC 9421 HTTP Message Signatures with the Web Bot Auth profile:
 * verify `Signature`, `Signature-Input` and `Signature-Agent` against the buyer's key directory
 * and deny unsigned or badly signed requests (acceptance: "unsigned request denied").
 *
 * Until then the step fails closed: every such request is denied unless the Worker runs with
 * ADMISSION = "mock-allow-unsigned", which only the local tests set. No wrangler config sets it.
 */
export type AdmissionResult = { allowed: true } | { allowed: false; detail: string };
export type AdmissionCheck = (request: Request) => Promise<AdmissionResult>;

export const MOCK_ALLOW_UNSIGNED = "mock-allow-unsigned";

export function admissionFor(mode: unknown): AdmissionCheck {
  if (mode === MOCK_ALLOW_UNSIGNED) return async () => ({ allowed: true });
  return async () => ({ allowed: false, detail: "RFC 9421 request signatures are required; admission is not built yet (build plan Day 5)" });
}
