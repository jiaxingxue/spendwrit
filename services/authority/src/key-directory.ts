/**
 * /.well-known/http-message-signatures-directory (Web Bot Auth): the public key this deployment signs
 * supplier requests with. Previews and local runs only, whose key is made on first use
 * (signing-keys.ts). Production publishes the file Generate keys commits to the buyer site, so here
 * it is 404.
 */
import { DIRECTORY_MEDIA_TYPE, DIRECTORY_PATH, directoryDocument } from "@spendwrit/supplier-kit/web-bot-auth";
import { problem } from "./http.js";
import type { SigningKeys } from "./signing-keys.js";

export function isKeyDirectory(request: Request): boolean {
  return new URL(request.url).pathname === DIRECTORY_PATH;
}

export async function keyDirectory(request: Request, keys: SigningKeys): Promise<Response> {
  if (request.method !== "GET" || !keys.selfProvisioned) return problem("notFound");
  const key = await keys.signer("web_bot_auth").catch(() => null);
  if (!key) return problem("misconfigured", { detail: "This deployment has no Web Bot Auth key." });
  const { kty, crv, x } = key.publicJwk as { kty: string; crv: string; x: string };
  return new Response(JSON.stringify(await directoryDocument([{ kty, crv, x }])), { headers: { "content-type": DIRECTORY_MEDIA_TYPE, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
}
