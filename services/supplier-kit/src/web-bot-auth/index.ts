/**
 * What a buyer back end needs to call a supplier (package export `@spendwrit/supplier-kit/web-bot-auth`):
 * the request signer and the key directory document. Only these files are imported, never the
 * supplier Worker itself, so the authority and the suppliers cannot drift apart on the wire format.
 */
import { canonicalize } from "@spendwrit/mandates";
import { signRequest, type SignOptions } from "./signer.js";

export { DIRECTORY_MEDIA_TYPE, DIRECTORY_PATH, directoryDocument, readCapped } from "./directory.js";
export { signRequest, type SignOptions, type WebBotAuthKey } from "./signer.js";

/**
 * A signed JSON POST: the body is `value`'s JCS bytes, the bytes Content-Digest covers. `extra` adds
 * headers; the signature covers those named in `options.extraComponents`.
 */
export async function signedJsonPost(url: string, value: unknown, options: SignOptions, extra: Record<string, string> = {}): Promise<{ method: "POST"; headers: Record<string, string>; body: string }> {
  const body = canonicalize(value);
  const headers = { "content-type": "application/json", accept: "application/json", ...extra };
  const signed = await signRequest(new Request(url, { method: "POST", headers, body }), options);
  return { method: "POST", headers: { ...headers, ...signed }, body };
}
