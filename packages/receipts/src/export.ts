/**
 * Chain export (contracts schemas/chain-export.json): what GET /api/receipts/chain returns and what
 * the Verifier and the MCP `verify_receipt` tool (WS8) consume. Self-contained apart from the
 * public JWKS at jwks_uri.
 */
import type { ChainExport, HttpsOrigin, Receipt, Timestamp } from "@spendwrit/contracts";
import { parseStrictJson } from "@spendwrit/mandates";
import { jwksUriFor } from "./jwks.js";

export const CHAIN_EXPORT_FORMAT = "spendwrit-receipt-chain" as const;
export const CHAIN_EXPORT_FORMAT_VERSION = "1" as const;
export const CONTRACT_VERSION = "1.0.0" as const;
/** Upper bound on receipts a verifier accepts in one export (Workers CPU and memory). */
export const DEFAULT_MAX_RECEIPTS = 5000;

export interface ExportChainInput {
  issuer: HttpsOrigin;
  /** Contiguous receipts in seq order (all of one chain). */
  receipts: readonly Receipt[];
  exported_at: Timestamp;
  checkpoints?: ChainExport["checkpoints"];
  external_records?: ChainExport["external_records"];
}

/** Build a chain export from a contiguous run of receipts. Throws if the run is not contiguous. */
export function exportChain(input: ExportChainInput): ChainExport {
  const { receipts } = input;
  const first = receipts[0];
  const last = receipts[receipts.length - 1];
  if (!first || !last) throw new Error("exportChain: at least one receipt is required");
  receipts.forEach((receipt, index) => {
    if (receipt.chain_id !== first.chain_id) throw new Error("exportChain: receipts from more than one chain");
    if (receipt.seq !== first.seq + index) throw new Error("exportChain: receipts are not a contiguous seq run");
    if (index > 0 && receipt.prev_hash !== (receipts[index - 1] as Receipt).hash) throw new Error(`exportChain: seq ${receipt.seq} does not link to the receipt before it`);
  });
  const out: ChainExport = {
    format: CHAIN_EXPORT_FORMAT,
    format_version: CHAIN_EXPORT_FORMAT_VERSION,
    chain_id: first.chain_id,
    issuer: input.issuer,
    jwks_uri: jwksUriFor(input.issuer),
    exported_at: input.exported_at,
    from_seq: first.seq,
    length: receipts.length,
    head_hash: last.hash,
    receipts: [...receipts],
    contract_version: CONTRACT_VERSION,
    synthetic: true
  };
  if (input.checkpoints) out.checkpoints = input.checkpoints;
  if (input.external_records) out.external_records = input.external_records;
  return out;
}

/**
 * The slice GET /api/receipts/chain?request_id= returns: every receipt from the genesis through the
 * last one bound to the request ID, so each of them can be verified back to seq 0 without an anchor.
 * Returns undefined when no receipt is bound to the request ID.
 */
export function receiptsForRequest(receipts: readonly Receipt[], request_id: string): Receipt[] | undefined {
  let last = -1;
  receipts.forEach((receipt, index) => {
    if (receipt.request_id === request_id) last = index;
  });
  return last < 0 ? undefined : receipts.slice(0, last + 1);
}

/**
 * Parse an export from untrusted text: duplicate member names are refused (two spellings of one
 * receipt must not exist), as is any non-integer number (money, seq and length are integers).
 * Shape is checked by verifyChain, which fails closed on anything unexpected.
 */
export function parseChainExport(text: string, maxBytes = 8 * 1024 * 1024): unknown {
  if (text.length > maxBytes) throw new Error(`parseChainExport: export larger than ${maxBytes} characters`);
  return parseStrictJson(text, { integersOnly: true });
}

export function serializeChainExport(chain: ChainExport): string {
  return JSON.stringify(chain);
}
