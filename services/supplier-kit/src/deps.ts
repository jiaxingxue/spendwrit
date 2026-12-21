/**
 * Everything a request handler needs, injected so the same handlers run in the Worker (index.ts
 * builds these from env bindings) and in Node unit tests (in-memory store, mock acquirer, fixed
 * clock and IDs).
 */
import type { Jwks, NonceLedgerPort } from "@spendwrit/mandates";
import type { SimAcquirerPort } from "./acquirer.js";
import type { AdmissionCheck } from "./admission.js";
import type { SupplierConfig } from "./configs.js";
import type { SupplierSigner } from "./keys.js";
import type { Misbehaviour } from "./misbehaviour.js";
import type { SessionStore } from "./store.js";

export interface KitDeps {
  config: SupplierConfig;
  misbehaviour: Misbehaviour;
  signer: SupplierSigner;
  store: SessionStore;
  /** Absent → complete fails closed (no payment is attempted). */
  acquirer?: SimAcquirerPort;
  /** Required by verifyCompleteRequest; absent → every complete is rejected (fail closed). */
  nonceLedger?: NonceLedgerPort;
  /** The authority's pinned mandate JWKS; absent → every complete is rejected. */
  issuerJwks?: Jwks;
  expectedIssuer: string;
  admission: AdmissionCheck;
  /** Unix seconds. */
  now: () => number;
  newId: (prefix: string) => string;
  sleep: (ms: number) => Promise<void>;
  /** Delay for the timeout misbehaviour. */
  timeoutMs: number;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** `<prefix>_<20 random base64url-safe chars>` (contracts common.json id pattern). */
export function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}
