/**
 * A supplier's AgentFacts: a short signed file in which it says who it is
 * (GET <supplier>/.well-known/agentfacts.json; services/supplier-kit/src/agentfacts.ts).
 *
 * The supplier signs it itself. So it shows that a quote comes from the supplier on our list, at the
 * address on our list, with the key we hold for it. No independent party vouches for the supplier.
 */
import type { IdentityCheck, PublicJwk, ReceiptCheck, Supplier } from "@spendwrit/contracts";
import { parseJsonObject, verifyCompact } from "./supplier-files.js";

export const AGENTFACTS_PATH = "/.well-known/agentfacts.json";
/** The longest a file may be valid, and how far a supplier's clock may run ahead of ours. */
const MAX_LIFETIME_S = 24 * 3600;
const CLOCK_SKEW_S = 60;

export interface IdentityVerdict {
  result: IdentityCheck;
  checks: ReceiptCheck[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Does the file name exactly this supplier, and only addresses on its own site? */
function names(facts: Record<string, unknown>, supplier: Supplier): boolean {
  const { provider, endpoints } = facts;
  const listed = isRecord(endpoints) ? endpoints.static : undefined;
  return (
    facts.id === supplier.merchant_id &&
    facts.label === supplier.name &&
    isRecord(provider) && provider.name === supplier.name && provider.url === supplier.origin &&
    Array.isArray(listed) && listed.length > 0 && listed.every((url) => typeof url === "string" && url.startsWith(`${supplier.origin}/`)) &&
    facts.synthetic === true
  );
}

/**
 * Check the file that came with a quote. `jws` is null when it could not be read. `quote_kid` is the
 * key that signed the quote: the same key must have signed this.
 */
export async function verifyAgentFacts(jws: string | null, keys: readonly PublicJwk[], supplier: Supplier, quote_kid: string, now_ms: number): Promise<IdentityVerdict> {
  const checks: ReceiptCheck[] = [];
  const pass = (check: string) => checks.push({ check, result: "pass" });
  const fail = (check: string, result: IdentityCheck): IdentityVerdict => {
    checks.push({ check, result: "fail", reason_code: "VENDOR_AGENTFACTS_INVALID" });
    return { result, checks };
  };
  if (jws === null) return fail("agentfacts.read", "unreadable");
  pass("agentfacts.read");
  const verdict = await verifyCompact(jws, "spendwrit-agentfacts+jws", keys.filter((k) => k.kid === quote_kid));
  if (!verdict.ok) return fail("agentfacts.signature", "bad_signature");
  pass("agentfacts.signature");
  const facts = parseJsonObject(verdict.payload);
  const { iat, exp } = facts ?? {};
  const now = Math.floor(now_ms / 1000);
  if (!facts || !names(facts, supplier) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || (iat as number) > now + CLOCK_SKEW_S || (exp as number) <= (iat as number) || (exp as number) - (iat as number) > MAX_LIFETIME_S) {
    return fail("agentfacts.details", "wrong_details");
  }
  pass("agentfacts.details");
  if ((exp as number) <= now) return fail("agentfacts.valid_until", "expired");
  pass("agentfacts.valid_until");
  return { result: "valid", checks };
}
