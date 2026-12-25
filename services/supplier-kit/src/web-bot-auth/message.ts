/**
 * RFC 9421 HTTP Message Signatures building blocks shared by the buyer-side signer and the
 * supplier's verifier: component values, the signature base (RFC 9421 §2.5), Content-Digest
 * (RFC 9530, sha-256 only) and the Ed25519 key thumbprint (RFC 7638 with RFC 8037 §A.3).
 */
import { serializeBareItem, serializeInnerList, serializeMember, parseDictionary, isInnerList, type InnerList, type Item, SfError } from "./sf.js";

/** Derived components this profile can sign (RFC 9421 §2.2). */
const DERIVED = new Set(["@method", "@authority", "@scheme", "@target-uri", "@path", "@query"]);

export class ComponentError extends Error {}

function authority(url: URL): string {
  // URL.host already drops a default port; RFC 9421 §2.2.3 wants lowercase host.
  return url.host.toLowerCase();
}

/** The value of one covered component, or ComponentError if the request lacks it. */
export function componentValue(request: Request, component: Item): string {
  if (typeof component.value !== "string") throw new ComponentError("component identifiers are strings");
  const name = component.value;
  const url = new URL(request.url);
  if (name.startsWith("@")) {
    if (!DERIVED.has(name) || component.params.length > 0) throw new ComponentError(`component ${name} is not supported`);
    switch (name) {
      case "@method":
        return request.method.toUpperCase();
      case "@authority":
        return authority(url);
      case "@scheme":
        return url.protocol.replace(/:$/, "").toLowerCase();
      case "@target-uri":
        return url.href;
      case "@path":
        return url.pathname || "/";
      default:
        return url.search || "?";
    }
  }
  if (name !== name.toLowerCase() || !/^[a-z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) throw new ComponentError(`bad component name ${name}`);
  const raw = request.headers.get(name);
  if (raw === null) throw new ComponentError(`header ${name} is not present`);
  if (component.params.length === 0) return raw.trim();
  // Only `key` (RFC 9421 §2.1.2): one member of a Dictionary field, re-serialized.
  if (component.params.length !== 1 || component.params[0]![0] !== "key" || typeof component.params[0]![1] !== "string") throw new ComponentError(`component ${name} has unsupported parameters`);
  const key = component.params[0]![1];
  let dict;
  try {
    dict = parseDictionary(raw);
  } catch {
    throw new ComponentError(`header ${name} is not a Dictionary`);
  }
  const member = dict.get(key);
  if (!member) throw new ComponentError(`header ${name} has no member ${key}`);
  return serializeMember(member);
}

/** `"name";params` as it appears on the left of a signature base line. */
export function componentId(component: Item): string {
  return serializeBareItem(component.value) + component.params.map(([k, v]) => `;${k}=${serializeBareItem(v)}`).join("");
}

/** RFC 9421 §2.5. Throws ComponentError on a duplicate or unavailable component. */
export function signatureBase(request: Request, signatureParams: InnerList): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const component of signatureParams.items) {
    const id = componentId(component);
    if (seen.has(id)) throw new ComponentError(`component ${id} is covered twice`);
    seen.add(id);
    if (id === '"@signature-params"') throw new ComponentError("@signature-params cannot be covered");
    lines.push(`${id}: ${componentValue(request, component)}`);
  }
  lines.push(`"@signature-params": ${serializeInnerList(signatureParams)}`);
  return lines.join("\n");
}

const enc = new TextEncoder();

export function b64(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

export function b64u(bytes: Uint8Array): string {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `sha-256=:<base64>:` over the exact body bytes (RFC 9530). */
export async function contentDigest(body: Uint8Array<ArrayBuffer>): Promise<string> {
  return `sha-256=:${b64(new Uint8Array(await crypto.subtle.digest("SHA-256", body)))}:`;
}

/** True when the Content-Digest header carries a sha-256 member equal to the body's digest. */
export async function contentDigestMatches(header: string, body: Uint8Array<ArrayBuffer>): Promise<boolean> {
  let dict;
  try {
    dict = parseDictionary(header);
  } catch (err) {
    if (err instanceof SfError) return false;
    throw err;
  }
  const member = dict.get("sha-256");
  if (!member || isInnerList(member) || !(member.value instanceof Uint8Array)) return false;
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const claimed = member.value;
  return claimed.length === actual.length && claimed.every((byte, i) => byte === actual[i]);
}

export interface Ed25519PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid?: string;
  [extra: string]: unknown;
}

/** RFC 7638 thumbprint (SHA-256, base64url) of an Ed25519 key, members per RFC 8037 §A.3. */
export async function ed25519Thumbprint(jwk: { crv: string; kty: string; x: string }): Promise<string> {
  const canonical = `{"crv":${JSON.stringify(jwk.crv)},"kty":${JSON.stringify(jwk.kty)},"x":${JSON.stringify(jwk.x)}}`;
  return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(canonical))));
}

export const utf8 = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s);
