/**
 * The supplier's payout details: where it wants to be paid (POST /api/payout-details, RFC 9421
 * admission like a quote request). Signed with its quote key under a type label of its own, for the
 * one reading the buyer names in `read_id`, so an old answer can't be sent again for a new reading.
 *
 * The reference is synthetic: it is no bank account and no money moves by it.
 */
import { CONTRACT_VERSION } from "@spendwrit/contracts";
import type { SupplierConfig } from "./configs.js";
import { signCompactJcs, type SupplierSigner } from "./keys.js";
import { CHANGED_PAYOUT, type Misbehaviour } from "./misbehaviour.js";

export const PAYOUT_TYP = "spendwrit-payout+jws";
const READ_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What the supplier publishes now. Misbehaviour (Supplier C): changed details. */
export const payoutNow = (config: SupplierConfig, misbehaviour: Misbehaviour) => (misbehaviour.has("change_payee") ? CHANGED_PAYOUT : config.payout);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The request body, or null unless it is exactly { buyer: { origin }, supplier: { merchant_id, origin }, read_id }. */
export function parsePayoutRead(raw: unknown, config: SupplierConfig): { buyer_origin: string; read_id: string } | null {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== "buyer,read_id,supplier" || !isRecord(raw.buyer) || !isRecord(raw.supplier)) return null;
  const { merchant_id, origin } = config.supplier;
  if (raw.supplier.merchant_id !== merchant_id || raw.supplier.origin !== origin) return null;
  if (typeof raw.buyer.origin !== "string" || typeof raw.read_id !== "string" || !READ_ID.test(raw.read_id)) return null;
  return { buyer_origin: raw.buyer.origin, read_id: raw.read_id };
}

/** `now` in seconds since the epoch. */
export async function signedPayoutDetails(config: SupplierConfig, signer: SupplierSigner, misbehaviour: Misbehaviour, read_id: string, now: number): Promise<{ jws: string }> {
  const { account_ref, changed_at } = payoutNow(config, misbehaviour);
  const payout = { merchant_id: config.supplier.merchant_id, account_ref, changed_at, read_id, iat: now, contract_version: CONTRACT_VERSION, synthetic: true };
  return { jws: await signCompactJcs({ alg: "ES256", kid: signer.kid, typ: PAYOUT_TYP }, payout, signer.privateKey) };
}
