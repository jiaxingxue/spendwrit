/**
 * The suppliers' public signing keys, fixed here (approved by Chris, 28 Dec 2026). In production a
 * supplier's quotes, AgentFacts, payout details and checkouts verify with these keys and no others,
 * whatever its own site publishes: someone who takes over that site cannot bring a new key.
 *
 * They are the committed files sites/supplier-<x>/public/.well-known/jwks.json, and
 * test/supplier-files.test.ts fails when the two differ. After "Generate keys" rotates one, change it
 * here in the same deploy.
 *
 * Previews and local runs cannot use them: their suppliers make throwaway keys, which are read from
 * the same PR's supplier site.
 */
import type { PublicJwk } from "@spendwrit/contracts";

export type SupplierKeyPins = Record<string, PublicJwk[]>;

export const SUPPLIER_KEY_PINS: SupplierKeyPins = {
  "spendwrit-supplier-a": [{ kty: "EC", crv: "P-256", x: "RbmzbAZ64dlFTJZrwk11yeLo9qZeXnzSlbcFxTEdTR8", y: "Kz0dlbwb57PF7ws59Bd59v7l1nH9Rofc57pqrRm6Gdk", alg: "ES256", use: "sig", kid: "supplier-a-quote-20261225-FczffMWN" }],
  "spendwrit-supplier-b": [{ kty: "EC", crv: "P-256", x: "82WX_uNCLbv77V-yc6r_lwgOvvHfilEvW6s_l40Fcgw", y: "Vw8Ro2ko4ZHW1emvpDDvgfauCtH20MED3_bktpBjp0A", alg: "ES256", use: "sig", kid: "supplier-b-quote-20261225-6dHb7PYn" }],
  "spendwrit-supplier-c": [{ kty: "EC", crv: "P-256", x: "Um27KhyMTgLxwEc3vaCmdOPD1ywAefXmO9jgLfQbOjY", y: "6xV4yS0IUxD6A-4R-mZXDWPeH0_pfDtBy9l7fLhWs3s", alg: "ES256", use: "sig", kid: "supplier-c-quote-20261225-O1o99xpR" }]
};

/** Null only for "preview" and "local". Any other DEPLOYMENT value, and none, is production. */
export function pinsFor(deployment: string | undefined): SupplierKeyPins | null {
  return deployment === "preview" || deployment === "local" ? null : SUPPLIER_KEY_PINS;
}
