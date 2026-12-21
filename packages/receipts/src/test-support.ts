/**
 * Test support (not exported from the package): ajv with the contract schemas, throwaway keys made
 * at test time (none are stored), synthetic receipt drafts and fast-check arbitraries.
 */
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SCHEMA_NAMES, type Receipt } from "@spendwrit/contracts";
import { exportPublicJwk, generateEs256KeyPair } from "@spendwrit/mandates";
import { exportChain } from "./export.js";
import { buildJwks } from "./jwks.js";
import type { Es256Signer, Jwks } from "./jws.js";
import { ReceiptChainWriter, signApproval, type ReceiptDraft } from "./record.js";

const require = createRequire(import.meta.url);
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => Ajv2020;

function buildAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "x-unverified", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-mapping", schemaType: "object" });
  for (const name of SCHEMA_NAMES) {
    ajv.addSchema(JSON.parse(readFileSync(require.resolve(`@spendwrit/contracts/schemas/${name}.json`), "utf8")) as object);
  }
  return ajv;
}

export const ajv = buildAjv();

function validator(name: string): ValidateFunction {
  return ajv.getSchema(`https://spendwrit.dev/contracts/v1/${name}.json`) as ValidateFunction;
}

export function assertSchema(name: "receipt" | "chain-export", value: unknown): void {
  const validate = validator(name);
  if (!validate(value)) throw new Error(`${name} schema: ${ajv.errorsText(validate.errors)}`);
}

export function readContractJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(require.resolve(`@spendwrit/contracts/${path}`), "utf8")) as T;
}

export const ISSUER = "https://spendwrit-buyer.pages.dev" as const;
export const RECEIPT_KID = "authority-receipts-test-01";
export const APPROVER_KID = "approver-test-01";

export interface TestKeys {
  authority: Es256Signer;
  approver: Es256Signer;
  jwks: Jwks;
}

/** Fresh ES256 keys for the authority and one approver, and the JWKS publishing both. */
export async function makeKeys(receiptKid = RECEIPT_KID, approverKid = APPROVER_KID): Promise<TestKeys> {
  const authority = await generateEs256KeyPair();
  const approver = await generateEs256KeyPair();
  const jwks = buildJwks([await exportPublicJwk(authority.publicKey, { kid: receiptKid }), await exportPublicJwk(approver.publicKey, { kid: approverKid })]);
  return { authority: { kid: receiptKid, privateKey: authority.privateKey }, approver: { kid: approverKid, privateKey: approver.privateKey }, jwks };
}

/** verifyChain's key options for test keys: the JWKS plus the receipt and approver kids it must pin. */
export function pins(keys: { authority: Es256Signer; approver: Es256Signer; jwks: Jwks }): { jwks: Jwks; receiptKids: string[]; approverKids: string[] } {
  return { jwks: keys.jwks, receiptKids: [keys.authority.kid], approverKids: [keys.approver.kid] };
}

const VERSIONS = { policy_version: "policy-1.0.0", model_version: "jev-prompts-1.0.0", runtime_version: "authority-0.1.0+0000000", contract_version: "1.0.0" } as const;
const REQUEST_ID = "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60";

/** A synthetic draft; approval_decided drafts get a digest and a real approver signature. */
export async function draftFor(seq: number, event: Receipt["event"], keys: TestKeys, overrides: Partial<ReceiptDraft> = {}): Promise<ReceiptDraft> {
  const recorded_at = new Date(Date.UTC(2027, 0, 12, 17, 0, seq)).toISOString().replace(".000Z", "Z");
  const draft: ReceiptDraft = {
    receipt_id: `rcpt_synthetic_${String(seq).padStart(4, "0")}`,
    request_id: REQUEST_ID,
    event,
    actor: { actor_id: "svc_authority", role: "system" },
    subject: { requisition_id: "req_chairs_0001" },
    amount: { amount_minor: 478080 + seq, currency: "USD" },
    checks: [
      { check: "schema.requisition", result: "pass" },
      { check: "policy.doa", result: "pass", reason_code: "DOA_NEEDS_MANAGER" }
    ],
    versions: { ...VERSIONS },
    recorded_at,
    synthetic: true,
    ...overrides
  };
  if (event === "approval_decided" || event === "mandate_issued" || event === "card_minted" || event === "authorization_decided") {
    draft.approved_action_digest ??= "6omp9Qpo2cP9ryrQqlFLFm2VIOg9VY7ZzdryvHWB-5k";
  }
  if (event === "approval_decided") {
    draft.actor = { actor_id: "usr_manager_mika", role: "manager" };
    draft.approver_signature ??= await signApproval(draft.approved_action_digest as string, keys.approver, "inbox", recorded_at);
  }
  return draft;
}

export const EVENTS_IN_ORDER: Receipt["event"][] = [
  "requisition_created",
  "precheck_decided",
  "quotes_requested",
  "quote_received",
  "award_made",
  "approval_requested",
  "approval_decided",
  "checkout_signed",
  "mandate_issued",
  "card_minted",
  "authorization_decided",
  "order_confirmed",
  "ledger_synced",
  "goods_received"
];

/** An honest chain of `length` receipts and its export. */
export async function honestChain(length: number, keys: TestKeys, chain_id = "chn_synthetic_test") {
  const writer = new ReceiptChainWriter(chain_id, keys.authority);
  for (let seq = 0; seq < length; seq += 1) {
    await writer.append(await draftFor(seq, EVENTS_IN_ORDER[seq % EVENTS_IN_ORDER.length] as Receipt["event"], keys));
  }
  const exported = exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z", external_records: [] });
  return { writer, exported };
}

/** Every leaf path of a JSON value (arrays by index), e.g. ["actor", "role"], ["checks", 1, "result"]. */
export function leafPaths(value: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) return value.length === 0 ? [prefix] : value.flatMap((item, i) => leafPaths(item, [...prefix, i]));
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value);
    return keys.length === 0 ? [prefix] : keys.flatMap((key) => leafPaths((value as Record<string, unknown>)[key], [...prefix, key]));
  }
  return [prefix];
}

export function getAt(root: unknown, path: readonly (string | number)[]): unknown {
  let node = root;
  for (const key of path) node = (node as Record<string | number, unknown>)[key];
  return node;
}

export function setAt(root: unknown, path: readonly (string | number)[], value: unknown): void {
  let node = root as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  node[path[path.length - 1] as string | number] = value;
}

/** A different JSON value of the same kind, chosen by `salt` (so every mutation is a real edit). */
export function mutateValue(value: unknown, salt: number): unknown {
  if (typeof value === "string") {
    if (value.length === 0) return "x";
    const i = salt % value.length;
    const c = value.charCodeAt(i);
    // Swap one character for another in the same class (keeps base64url/ID patterns plausible).
    const replacement = c === 65 ? "B" : c === 48 ? "1" : c === 97 ? "b" : String.fromCharCode(c >= 65 && c <= 90 ? 65 : c >= 97 && c <= 122 ? 97 : c >= 48 && c <= 57 ? 48 : 65);
    return value.slice(0, i) + replacement + value.slice(i + 1);
  }
  if (typeof value === "number") return value + 1 + (salt % 7);
  if (typeof value === "boolean") return !value;
  if (value === null) return 0;
  if (Array.isArray(value)) return [...value, "x"];
  return { ...(value as object), x: 1 };
}

export const arbSalt = fc.nat({ max: 1_000_000 });
