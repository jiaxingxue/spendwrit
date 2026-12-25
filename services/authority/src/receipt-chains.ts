/** The signed chain for MCP `verify_receipt` (../mcp/src/sources.ts): the caller's own demo run, from D1. */
import type { HttpsOrigin } from "@spendwrit/contracts";
import { buildJwks } from "@spendwrit/receipts";
import type { ReceiptChainSource } from "../mcp/src/sources.js";
import type { D1ReceiptLog } from "./receipts.js";
import type { SigningKeys } from "./signing-keys.js";
import { DEFAULT_DEMO_RUN } from "./store.js";

export function signedReceiptChains(deps: { log: D1ReceiptLog; keys: SigningKeys; issuer: HttpsOrigin; now: () => number }): ReceiptChainSource {
  return {
    available: true,
    async load(persona) {
      const receipt = await deps.keys.signer("receipt");
      if (!receipt) return null;
      const approval = await deps.keys.signer("approval");
      const exported_at = new Date(deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      const chain = await deps.log.export({ org_id: persona.org_id, demo_run: persona.demo_run ?? DEFAULT_DEMO_RUN }, { issuer: deps.issuer, exported_at });
      if (!chain) return null;
      return { chain, jwks: buildJwks(await deps.keys.publicEs256()), receiptKids: [receipt.kid], approverKids: approval ? [approval.kid] : [] };
    }
  };
}
