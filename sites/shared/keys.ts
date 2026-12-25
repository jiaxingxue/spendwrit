// Public key files under /.well-known/ on the Buyer Desk and the supplier storefronts.
//
//   Preview     https://pr-<N>.spendwrit-pv-<site>.pages.dev only: the preview Workers make their own
//               throwaway keys, so the request goes to the site's Worker (service binding), unchanged.
//   Everything  the static file committed by the Generate keys workflow, and nothing else. If it is
//   else        missing, unreadable, or names a preview key or a private key member, the answer is a
//               503 problem: a deployment without its keys must be seen, never papered over.
//
// The preview test is on the exact host, which Cloudflare only routes to that Pages project, so no
// variable or binding can make production serve preview keys. Rules in public/_headers do not apply
// to Function responses, so the media type and CORS are set here for the static file.
import { scrubbedWith, type ServiceBinding } from "../buyer/src/server/forward";
import { problem } from "./forward";

export const JWKS_TYPE = "application/jwk-set+json";
/** draft-ietf-webbotauth-httpsig-protocol-01: suppliers read the buyer's agent keys with this type. */
export const DIRECTORY_TYPE = "application/http-message-signatures-directory+json";

export type KeySite = "buyer" | "supplier-a" | "supplier-b" | "supplier-c";
export type KeyContext<B extends string> = { request: Request; env: Partial<Record<B, ServiceBinding>>; next: (input?: Request) => Promise<Response> };

/** True only for `https://pr-<N>.spendwrit-pv-<site>.pages.dev`, the alias of one PR's own preview. */
export function isPreviewOf(url: string, site: KeySite): boolean {
  const { protocol, hostname, port } = new URL(url);
  const dot = hostname.indexOf(".");
  return protocol === "https:" && port === "" && /^pr-[1-9][0-9]{0,5}$/.test(hostname.slice(0, dot)) && hostname.slice(dot + 1) === `spendwrit-pv-${site}.pages.dev`;
}

const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k"];

/** Why this text may not be served as a production key document, or null. */
export function keyFileProblem(text: string): string | null {
  let keys: unknown;
  try { keys = (JSON.parse(text) as { keys?: unknown } | null)?.keys; } catch { return "it is not JSON"; }
  if (!Array.isArray(keys) || keys.length === 0) return "it lists no keys";
  for (const key of keys as unknown[]) {
    if (typeof key !== "object" || key === null) return "it lists something that is not a key";
    if (PRIVATE_MEMBERS.some((m) => m in key)) return "it holds a private key member";
    if (/^preview-/i.test(String((key as { kid?: unknown }).kid ?? ""))) return "it names a preview key";
  }
  return null;
}

/** The Pages Function for one key file of one site. */
export function keyFile<B extends string>(site: KeySite, binding: B, type: string): (context: KeyContext<B>) => Promise<Response> {
  return async ({ request, env, next }) => {
    if (request.method !== "GET" && request.method !== "HEAD") return problem(405, "Method not allowed", "Allowed: GET, HEAD.", { allow: "GET, HEAD" });
    if (isPreviewOf(request.url, site)) {
      const worker = env[binding];
      if (!worker) return problem(503, "Keys not available", "This preview is not connected to the service that holds its public keys.");
      return worker.fetch(await scrubbedWith(request, ["accept"]));
    }
    // A HEAD request would get the file without its text, which has to be checked too.
    const file = await next(new Request(request.url));
    const text = file.status === 200 ? await file.text() : "";
    const why = file.status === 200 ? keyFileProblem(text) : "it is not deployed";
    if (why) return problem(503, "Keys not available", `This deployment's public key file cannot be served: ${why}.`);
    return new Response(request.method === "HEAD" ? null : text, {
      headers: { "content-type": type, "cache-control": "public, max-age=300", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" },
    });
  };
}
