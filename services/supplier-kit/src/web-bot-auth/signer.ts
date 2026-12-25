/**
 * Buyer-side signer for Web Bot Auth requests (draft-ietf-webbotauth-httpsig-protocol-01 over
 * RFC 9421). The authority (WS4) calls this before each quote request or UCP checkout write it
 * sends a supplier; the supplier's admission step (verify.ts) checks it. The private key is the
 * buyer's Ed25519 key (WEB_BOT_AUTH_SIGNING_JWK, a Worker secret); tests use keys generated in
 * memory. RFC 9421 here proves who sent the request, not that they may buy anything.
 *
 * Covered components, in the frozen quote-request order: `@method`, `@authority`, `@path`,
 * `content-digest`, `signature-agent;key="<label>"`, then any `extraComponents` (header names,
 * e.g. `idempotency-key` on checkout writes). Parameters: created, expires, keyid, alg, nonce,
 * tag="web-bot-auth". Signature-Agent is sent in the dictionary form the draft requires.
 */
import { b64, b64u, contentDigest, signatureBase, utf8 } from "./message.js";
import { serializeBareItem, serializeInnerList, type InnerList, type Item } from "./sf.js";

export const WEB_BOT_AUTH_TAG = "web-bot-auth";
export const DEFAULT_LABEL = "sig1";
/** Signature lifetime the signer uses by default; the verifier accepts at most 300 s. */
export const DEFAULT_TTL_S = 60;

export interface WebBotAuthKey {
  /** RFC 8037 thumbprint of the public key (as listed in the key directory). */
  keyid: string;
  privateKey: CryptoKey;
}

export interface SignOptions {
  key: WebBotAuthKey;
  /** The buyer origin whose /.well-known/http-message-signatures-directory holds the key. */
  signatureAgent: string;
  /** Unix seconds. */
  created: number;
  expires?: number;
  nonce?: string;
  label?: string;
  extraComponents?: string[];
}

export interface SignedHeaders {
  "content-digest": string;
  "signature-agent": string;
  "signature-input": string;
  signature: string;
}

/** A fresh 256-bit base64url nonce. */
export function newNonce(): string {
  return b64u(crypto.getRandomValues(new Uint8Array(32)));
}

const str = (value: string): Item => ({ value, params: [] });

/**
 * Sign a request about to be sent. Returns the four headers to add; `request` itself is not
 * changed (its body is read from a clone).
 */
export async function signRequest(request: Request, options: SignOptions): Promise<SignedHeaders> {
  const label = options.label ?? DEFAULT_LABEL;
  const body = new Uint8Array(await request.clone().arrayBuffer());
  const headers = new Headers(request.headers);
  const digest = await contentDigest(body);
  const agent = `${label}=${serializeBareItem(options.signatureAgent)}`;
  headers.set("content-digest", digest);
  headers.set("signature-agent", agent);
  const params: InnerList = {
    items: [str("@method"), str("@authority"), str("@path"), str("content-digest"), { value: "signature-agent", params: [["key", label]] }, ...(options.extraComponents ?? []).map((name) => str(name.toLowerCase()))],
    params: [
      ["created", options.created],
      ["expires", options.expires ?? options.created + DEFAULT_TTL_S],
      ["keyid", options.key.keyid],
      ["alg", "ed25519"],
      ["nonce", options.nonce ?? newNonce()],
      ["tag", WEB_BOT_AUTH_TAG]
    ]
  };
  const unsigned = new Request(request.url, { method: request.method, headers });
  const base = signatureBase(unsigned, params);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", options.key.privateKey, utf8(base)));
  return { "content-digest": digest, "signature-agent": agent, "signature-input": `${label}=${serializeInnerList(params)}`, signature: `${label}=:${b64(signature)}:` };
}

/** Convenience: a copy of `request` with the signature headers added. */
export async function signedRequest(request: Request, options: SignOptions): Promise<Request> {
  const signed = await signRequest(request, options);
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(signed)) headers.set(name, value);
  const body = ["GET", "HEAD"].includes(request.method) ? null : await request.clone().arrayBuffer();
  return new Request(request.url, { method: request.method, headers, body });
}
