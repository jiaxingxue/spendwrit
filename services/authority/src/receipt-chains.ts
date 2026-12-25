/**
 * The signed chain for MCP `verify_receipt` (../mcp/src/sources.ts): the caller's own demo run, from
 * D1. One call checks at most VERIFY_WINDOW receipts, ending at the one asked for, so its CPU use is
 * bounded (packages/receipts/BENCH.md). The receipt before the window is taken from D1 as its anchor;
 * the tool says so, and the Verifier site checks from the first receipt.
 */
import type { HttpsOrigin } from "@spendwrit/contracts";
import { buildJwks } from "@spendwrit/receipts";
import type { ReceiptChainSource } from "../mcp/src/sources.js";
import type { D1ReceiptLog, ReceiptScope } from "./receipts.js";
import type { SigningKeys } from "./signing-keys.js";
import { DEFAULT_DEMO_RUN } from "./store.js";

export const VERIFY_WINDOW = 40;

export function signedReceiptChains(deps: { log: D1ReceiptLog; keys: SigningKeys; issuer: HttpsOrigin; now: () => number }): ReceiptChainSource {
  return {
    available: true,
    async load(persona, query) {
      const receipt = await deps.keys.signer("receipt");
      if (!receipt) return null;
      const scope: ReceiptScope = { org_id: persona.org_id, demo_run: persona.demo_run ?? DEFAULT_DEMO_RUN };
      await deps.log.flush(scope);
      // An unknown ID still gets the latest window, and the tool answers that nothing matched.
      const last = (await deps.log.positionOf(scope, query)) ?? (await deps.log.lastSeq(scope));
      if (last === null) return null;
      const from_seq = Math.max(0, last - VERIFY_WINDOW + 1);
      const exported_at = new Date(deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      const chain = await deps.log.export(scope, { issuer: deps.issuer, exported_at, from_seq, to_seq: last });
      if (!chain) return null;
      const approval = await deps.keys.signer("approval");
      const anchor = from_seq === 0 ? null : await deps.log.hashAt(scope, from_seq - 1);
      return {
        chain,
        jwks: buildJwks(await deps.keys.publicEs256()),
        receiptKids: [receipt.kid],
        approverKids: approval ? [approval.kid] : [],
        ...(anchor !== null ? { anchor: { seq: from_seq - 1, hash: anchor } } : {})
      };
    }
  };
}
