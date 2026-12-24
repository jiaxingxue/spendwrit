/**
 * Supplier-side verification of a Web Bot Auth request signature
 * (draft-ietf-webbotauth-httpsig-protocol-01 over RFC 9421, Ed25519 only). This establishes
 * which agent sent the request. It grants no authority: the mandate check on complete and the
 * authority's own gates still decide.
 *
 * A request is admitted only if all of these hold, checked in this order (cheap checks first,
 * the key directory fetch next, and the nonce is claimed last so a forged request cannot burn
 * a real one):
 *  1. `Signature-Input` and `Signature` are present, parse as Dictionaries, and exactly one
 *     signature carries `tag="web-bot-auth"`.
 *  2. `Signature-Agent` is present, is a Dictionary with a String member for that label (with
 *     no parameters), and names a trusted agent (the buyer origin, or its well-known directory URL).
 *  3. Parameters: `created`, `expires`, `keyid` and `nonce` present; `alg`, if present, is
 *     `ed25519`; `expires - created` is between 1 and 300 s; `created` is not more than the
 *     skew allowance in the future; `expires` has not passed.
 *  4. Covered components include `@method`, `@authority`, `@path`, `content-digest`,
 *     `signature-agent;key="<label>"` and any extra the route requires; `Content-Digest` is
 *     present.
 *  5. `keyid` is in the agent's key directory (cached lookup) and the Ed25519 signature over
 *     the RFC 9421 signature base verifies.
 *  6. Only then is the body read (at most 64 KiB) and checked against `Content-Digest`.
 *  7. The (keyid, nonce) pair has not been seen before; it is remembered until `expires`.
 */
import type { KeyDirectoryCache } from "./directory.js";
import { directoryUrl, readCapped } from "./directory.js";
import { ComponentError, componentId, contentDigestMatches, signatureBase, utf8 } from "./message.js";
import { isInnerList, param, parseDictionary, SfError, type Dictionary, type InnerList } from "./sf.js";
import { WEB_BOT_AUTH_TAG } from "./signer.js";

export const MAX_VALIDITY_S = 300;
export const CLOCK_SKEW_S = 30;
/** Largest body admission will read to check Content-Digest (the checkout limit). */
export const MAX_SIGNED_BODY_BYTES = 64 * 1024;
const NONCE = /^[A-Za-z0-9_\-+/=]{22,128}$/;
const KEYID = /^[A-Za-z0-9_-]{43}$/;

/** Every way admission can refuse a request, in the order checked (`content_digest_mismatch` is
 * also returned after `body_too_large`, for a body that does not match). Shown to the caller in
 * the problem `type` and detail. */
export const ADMISSION_CODES = [
  "signature_missing",
  "signature_malformed",
  "signature_agent_missing",
  "signature_agent_malformed",
  "signature_agent_untrusted",
  "signature_params_invalid",
  "alg_not_allowed",
  "nonce_missing",
  "components_missing",
  "validity_too_long",
  "signature_not_yet_valid",
  "signature_expired",
  "content_digest_mismatch",
  "key_unknown",
  "directory_unavailable",
  "signature_invalid",
  "body_too_large",
  "nonce_replayed"
] as const;
export type AdmissionCode = (typeof ADMISSION_CODES)[number];

export type VerifyResult = { ok: true; keyid: string; agent: string; label: string; nonce: string; created: number; expires: number } | { ok: false; code: AdmissionCode; detail: string };

/** Atomic "first use wins" for (keyid, nonce); remembered until `expiresAt` (unix seconds). */
export interface NonceClaimer {
  claimNonce(key: string, expiresAt: number, now: number): Promise<boolean>;
}

export interface VerifyOptions {
  /** Trusted Signature-Agent values (origins or directory URLs). */
  trustedAgents: readonly string[];
  directory: KeyDirectoryCache;
  nonces: NonceClaimer;
  now: () => number;
  /** Header components the route requires on top of the base set (lowercase names). */
  extraRequired?: readonly string[];
}

const BASE_REQUIRED = ["@method", "@authority", "@path", "content-digest"] as const;

const deny = (code: AdmissionCode, detail: string): VerifyResult => ({ ok: false, code, detail });

function dict(raw: string): Dictionary | undefined {
  try {
    return parseDictionary(raw);
  } catch (err) {
    if (err instanceof SfError) return undefined;
    throw err;
  }
}

export async function verifyRequest(request: Request, options: VerifyOptions): Promise<VerifyResult> {
  const now = options.now();
  const inputRaw = request.headers.get("signature-input");
  const sigRaw = request.headers.get("signature");
  if (inputRaw === null || sigRaw === null) return deny("signature_missing", "the request carries no RFC 9421 Signature-Input and Signature headers");
  const inputs = dict(inputRaw);
  const sigs = dict(sigRaw);
  if (!inputs || !sigs) return deny("signature_malformed", "Signature-Input or Signature is not a valid Dictionary");

  const labels = [...inputs].filter(([, m]) => isInnerList(m) && param(m.params, "tag") === WEB_BOT_AUTH_TAG).map(([k]) => k);
  if (labels.length !== 1) return deny(labels.length === 0 ? "signature_params_invalid" : "signature_malformed", labels.length === 0 ? `no signature carries tag="${WEB_BOT_AUTH_TAG}"` : "more than one web-bot-auth signature");
  const label = labels[0]!;
  const sp = inputs.get(label) as InnerList;
  const sigMember = sigs.get(label);
  if (!sigMember || isInnerList(sigMember) || !(sigMember.value instanceof Uint8Array) || sigMember.value.length !== 64) return deny("signature_malformed", `Signature has no 64-byte Ed25519 value for ${label}`);
  const signature = sigMember.value;

  const agentRaw = request.headers.get("signature-agent");
  if (agentRaw === null) return deny("signature_agent_missing", "the Signature-Agent header is required (Web Bot Auth)");
  const agents = dict(agentRaw);
  const agentMember = agents?.get(label);
  // The draft says verifiers MUST ignore a member with parameters, so it counts as absent.
  if (!agentMember || isInnerList(agentMember) || typeof agentMember.value !== "string" || agentMember.params.length !== 0) return deny("signature_agent_malformed", `Signature-Agent must be a Dictionary with a String member "${label}" and no parameters`);
  const agent = agentMember.value;
  const dirUrl = directoryUrl(agent);
  const trusted = options.trustedAgents.map(directoryUrl).filter((u): u is string => u !== undefined);
  if (!dirUrl || !trusted.includes(dirUrl)) return deny("signature_agent_untrusted", "Signature-Agent does not name a trusted agent");

  const created = param(sp.params, "created");
  const expires = param(sp.params, "expires");
  const keyid = param(sp.params, "keyid");
  const nonce = param(sp.params, "nonce");
  const alg = param(sp.params, "alg");
  if (typeof created !== "number" || typeof expires !== "number" || typeof keyid !== "string" || !KEYID.test(keyid)) return deny("signature_params_invalid", "created, expires and a thumbprint keyid are required");
  if (alg !== undefined && alg !== "ed25519") return deny("alg_not_allowed", "only alg=ed25519 is accepted");
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return deny("nonce_missing", "a nonce of at least 128 bits is required");

  const covered = new Set(sp.items.map(componentId));
  const required = [...BASE_REQUIRED, ...(options.extraRequired ?? [])].map((c) => JSON.stringify(c));
  required.push(`"signature-agent";key=${JSON.stringify(label)}`);
  const missing = required.filter((c) => !covered.has(c));
  if (missing.length > 0) return deny("components_missing", `covered components must include ${missing.join(", ")}`);

  if (expires <= created) return deny("signature_params_invalid", "expires must be after created");
  if (expires - created > MAX_VALIDITY_S) return deny("validity_too_long", `signature validity may be at most ${MAX_VALIDITY_S} s`);
  if (created > now + CLOCK_SKEW_S) return deny("signature_not_yet_valid", "created is in the future");
  if (expires <= now) return deny("signature_expired", "the signature has expired");

  const digest = request.headers.get("content-digest");
  if (digest === null) return deny("content_digest_mismatch", "Content-Digest is required");

  const found = await options.directory.lookup(dirUrl, keyid, now);
  if (!found.ok) return deny(found.code, found.detail);

  let base: string;
  try {
    base = signatureBase(request, sp);
  } catch (err) {
    if (err instanceof ComponentError) return deny("components_missing", err.message);
    throw err;
  }
  if (!(await crypto.subtle.verify("Ed25519", found.key.key, signature, utf8(base)))) return deny("signature_invalid", "the signature does not verify against the agent's key");

  // The body is read only once the signature holds, and never past MAX_SIGNED_BODY_BYTES.
  const body = await readCapped(request.clone(), MAX_SIGNED_BODY_BYTES);
  if (!body) return deny("body_too_large", `a signed request body may be at most ${MAX_SIGNED_BODY_BYTES} bytes`);
  if (!(await contentDigestMatches(digest, body))) return deny("content_digest_mismatch", "Content-Digest does not match the body");

  if (!(await options.nonces.claimNonce(`${keyid}:${nonce}`, expires + CLOCK_SKEW_S, now))) return deny("nonce_replayed", "this nonce was already used");
  return { ok: true, keyid, agent, label, nonce, created, expires };
}
