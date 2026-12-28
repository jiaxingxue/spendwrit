/**
 * Supplier Kit Worker entry (spendwrit-supplier-kit-a/b/c). One codebase; wrangler.{a,b,c}.toml
 * choose the configuration. Bindings (see the configs):
 *
 *   SUPPLIER_CONFIG          "a" | "b" | "c"
 *   QUOTE_SIGNING_JWK        secret: private ES256 JWK (Generate keys workflow); never in the repo
 *   SUPPLIER_STATE           Durable Object (SupplierState): sessions and idempotency
 *   DEPLOYMENT               "preview" | "local"; anything else, or unset, is production (preview.ts)
 *   AUTHORITY_ISSUER         mandate issuer origin (the buyer). On previews, the preview buyer
 *                            project: the buyer trusted is its alias for the request's own PR
 *   AUTHORITY_MANDATE_JWKS   pinned public JWKS of the authority's mandate key (JSON). On previews it
 *                            is unset, and the key is read from that same buyer alias (preview.ts)
 *   NONCE_LEDGER             the NonceLedger Durable Object of services/nonce-ledger (script_name)
 *   SIM_ACQUIRER             service binding to spendwrit-sim-acquirer
 *   MISBEHAVIOUR             Supplier C only: comma-separated modes (misbehaviour.ts)
 *   DEMO_TESTS               Supplier C only: "on" lets the buyer ask for one test per request (demo-tests.ts)
 *   ADMISSION                tests only: "mock-allow-unsigned" (turns RFC 9421 admission off)
 *
 * RFC 9421 admission (Web Bot Auth) trusts one Signature-Agent: AUTHORITY_ISSUER (the buyer
 * origin). Its key directory is fetched with the global fetch and cached per isolate; nonces are
 * kept in SUPPLIER_STATE.
 *
 * Missing mandate or payment bindings never fail open: complete is rejected and nothing is
 * charged. Missing identity bindings (config, key, state) make every request a 503.
 * Production and previews bind all of them.
 */
import { NonceLedgerClient, type Jwks } from "@spendwrit/mandates";
import { ServiceBindingSimAcquirer, type FetcherLike } from "./acquirer.js";
import { admissionFor } from "./admission.js";
import { KeyDirectoryCache } from "./web-bot-auth/directory.js";
import { BUYER, configFor, type ConfigLetter } from "./configs.js";
import { randomId, type KitDeps } from "./deps.js";
import { signerFromJwk, type SupplierSigner } from "./keys.js";
import { DEFAULT_TIMEOUT_MS, parseMisbehaviour } from "./misbehaviour.js";
import { newPreviewQuoteKey, previewBuyer, PreviewIssuerKeys, selfProvisioned } from "./preview.js";
import { route } from "./router.js";
import { DurableSessionStore, type DurableObjectNamespaceLike } from "./state-do.js";

export { SupplierState } from "./state-do.js";

export interface Env {
  DEPLOYMENT?: string;
  SUPPLIER_CONFIG?: string;
  QUOTE_SIGNING_JWK?: string;
  SUPPLIER_STATE?: DurableObjectNamespaceLike;
  AUTHORITY_ISSUER?: string;
  AUTHORITY_MANDATE_JWKS?: string;
  NONCE_LEDGER?: DurableObjectNamespaceLike;
  SIM_ACQUIRER?: FetcherLike;
  MISBEHAVIOUR?: string;
  MISBEHAVIOUR_TIMEOUT_MS?: string;
  DEMO_TESTS?: string;
  ADMISSION?: string;
}

/** One named ledger for every closed-mandate nonce (mandates README, "Bindings"). */
export const NONCE_LEDGER_NAME = "closed-mandate-nonces-v1";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** One key directory cache per isolate, shared by requests. */
let directoryCache: KeyDirectoryCache | undefined;
function directory(): KeyDirectoryCache {
  directoryCache ??= new KeyDirectoryCache((input, init) => fetch(input, init), nowSeconds);
  return directoryCache;
}

/** Preview buyers' mandate keys, per isolate. */
const previewIssuers = new PreviewIssuerKeys((url, init) => fetch(url, init), nowSeconds);

let cachedSigner: { raw: string; signer: Promise<SupplierSigner> } | undefined;

function signerFor(raw: string | undefined): Promise<SupplierSigner> {
  if (!raw) return Promise.reject(new Error("QUOTE_SIGNING_JWK is not set"));
  if (cachedSigner?.raw !== raw) cachedSigner = { raw, signer: signerFromJwk(raw) };
  return cachedSigner.signer;
}

/** The kept preview key, per isolate (one supplier each). Only a finished read is shared between requests. */
let previewKey: string | undefined;

/** QUOTE_SIGNING_JWK. Only a preview or local deployment without one uses its own throwaway key. */
async function quoteKey(env: Env, letter: ConfigLetter, store: DurableSessionStore): Promise<string | undefined> {
  if (env.QUOTE_SIGNING_JWK || !selfProvisioned(env.DEPLOYMENT)) return env.QUOTE_SIGNING_JWK;
  previewKey ??= await store.previewQuoteKey(await newPreviewQuoteKey(letter));
  return previewKey;
}

/** Pinned issuer JWKS: public EC P-256 keys with a kid only. Anything else → undefined (fail closed). */
export function parsePinnedJwks(raw: string | undefined): Jwks | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { keys?: unknown };
    if (!Array.isArray(parsed.keys) || parsed.keys.length === 0) return undefined;
    for (const key of parsed.keys as Record<string, unknown>[]) {
      if (typeof key !== "object" || key === null || key.kty !== "EC" || key.crv !== "P-256" || typeof key.kid !== "string" || "d" in key) return undefined;
    }
    return parsed as Jwks;
  } catch {
    return undefined;
  }
}

export async function depsFromEnv(env: Env, requestUrl: string): Promise<KitDeps> {
  const config = configFor(env.SUPPLIER_CONFIG);
  if (!env.SUPPLIER_STATE) throw new Error("SUPPLIER_STATE binding is missing");
  const state = env.SUPPLIER_STATE;
  const ledger = env.NONCE_LEDGER;
  const timeout = Number(env.MISBEHAVIOUR_TIMEOUT_MS);
  const store = new DurableSessionStore(state.get(state.idFromName(`supplier-${config.letter}`)));
  const issuer = env.AUTHORITY_ISSUER ?? BUYER.origin;
  // On a preview only the buyer of the same PR is trusted; no PR alias, nobody is.
  const buyer = env.DEPLOYMENT === "preview" ? previewBuyer(requestUrl, issuer, config.letter) : issuer;
  // Read only for the request that verifies a mandate.
  const completing = new URL(requestUrl).pathname.endsWith("/complete");
  const issuerJwks = env.AUTHORITY_MANDATE_JWKS || env.DEPLOYMENT !== "preview" ? parsePinnedJwks(env.AUTHORITY_MANDATE_JWKS) : buyer && completing ? await previewIssuers.get(buyer) : undefined;
  return {
    config,
    misbehaviour: parseMisbehaviour(env.MISBEHAVIOUR, config),
    demoTests: env.DEMO_TESTS === "on",
    signer: await signerFor(await quoteKey(env, config.letter, store)),
    store,
    ...(env.SIM_ACQUIRER ? { acquirer: new ServiceBindingSimAcquirer(env.SIM_ACQUIRER) } : {}),
    ...(ledger ? { nonceLedger: new NonceLedgerClient(ledger.get(ledger.idFromName(NONCE_LEDGER_NAME))) } : {}),
    ...(issuerJwks ? { issuerJwks } : {}),
    expectedIssuer: buyer ?? issuer,
    admission: admissionFor(env.ADMISSION, { trustedAgents: buyer === null ? [] : [buyer], directory: directory(), nonces: store, now: nowSeconds }),
    now: nowSeconds,
    newId: randomId,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs: Number.isSafeInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let deps: KitDeps;
    try {
      deps = await depsFromEnv(env, request.url);
    } catch {
      // Configuration problem: say so without echoing any value.
      return new Response(JSON.stringify({ error: "supplier kit is not configured" }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    try {
      return await route(deps, request);
    } catch {
      return new Response(JSON.stringify({ error: "internal error" }), { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
  }
};
