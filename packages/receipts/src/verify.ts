/**
 * Chain verification: recompute every hash, check every ES256 signature against the pinned JWKS,
 * walk the prev_hash links and the seq run, and check the export envelope. Any single-field edit,
 * reordering, deletion or insertion makes verification fail, and the report locates it: the first
 * break names the position, seq and receipt_id, the failed checks and the field(s) the evidence
 * points to, plus a diagnosis (edited, reordered, deleted, inserted).
 *
 * Never throws on bad input: every malformed value becomes a failed check (fail closed).
 * Runs on Workers, browsers (the Verifier site) and Node: WebCrypto only.
 */
import { GENESIS_PREV_HASH, type ChainExport, type Receipt } from "@spendwrit/contracts";
import { canonicalize, sha256B64u, type Jwks } from "@spendwrit/mandates";
import { CHAIN_EXPORT_FORMAT, CHAIN_EXPORT_FORMAT_VERSION, CONTRACT_VERSION, DEFAULT_MAX_RECEIPTS } from "./export.js";
import { JWKS_PATH } from "./jwks.js";
import { verifyDetached } from "./jws.js";
import { APPROVER_SIGNATURE_EVENTS, DIGEST_REQUIRED_EVENTS, approverSigningPayload, unsignedPart } from "./record.js";

export type CheckResult = "pass" | "fail" | "skipped";

export type ReceiptCheckName = "shape" | "hash" | "signature" | "prev_link" | "seq" | "chain_id" | "approved_action_digest" | "approver_signature" | "sanctions_list";

export type ExportCheckName =
  | "shape"
  | "format"
  | "format_version"
  | "contract_version"
  | "synthetic"
  | "issuer"
  | "jwks_uri"
  | "chain_id"
  | "from_seq"
  | "length"
  | "head_hash"
  | "exported_at"
  | "checkpoints"
  | "tsa_checkpoint"
  | "external_records"
  | "trusted_point";

export interface ReceiptCheck {
  scope: "receipt";
  /** Position in the export's receipts array. */
  index: number;
  seq: number | null;
  receipt_id: string | null;
  check: ReceiptCheckName;
  result: CheckResult;
  detail?: string;
}

export interface ExportCheck {
  scope: "export";
  check: ExportCheckName;
  result: CheckResult;
  detail?: string;
}

/** Where verification broke. One per failing receipt position, then one per failing envelope check. */
export interface ChainBreak {
  scope: "receipt" | "export";
  index: number | null;
  seq: number | null;
  receipt_id: string | null;
  /** The checks that failed here. */
  checks: string[];
  /**
   * The field(s) the evidence points to. For a receipt: `hash` (hash edited, signed bytes intact),
   * `signature` (signature edited, or content re-hashed without the key), `seq`, `prev_hash`,
   * `chain_id`, `approved_action_digest`/`approver_signature`, or `signed content` (one of the hashed
   * fields; the frozen format has no per-field digests, so it can't say which). Empty when the
   * receipt itself is intact but sits in the wrong place (a receipt before it was deleted, moved or
   * inserted). For the envelope: the export member.
   */
  fields: string[];
  detail: string;
}

/** `unanchored`: a partial export whose first receipt links to nothing the verifier trusts. */
export type ChainDiagnosis = "intact" | "edited" | "reordered" | "deleted" | "inserted" | "unanchored";

export interface ChainVerification {
  valid: boolean;
  /** Catalogue code when invalid. */
  reason_code?: "RECEIPT_CHAIN_BROKEN";
  diagnosis: ChainDiagnosis;
  /**
   * True when the first receipt links to the genesis value or to a trusted point. False for a
   * partial export with no trusted anchor: deleting its first receipts is then undetectable. Such
   * an export is invalid unless the caller passed `allowUnanchored: true`, and is never anchored.
   */
  anchored: boolean;
  chain_id: string | null;
  /** Receipts examined. */
  length: number;
  /** Stored hash of the last receipt examined. */
  head_hash: string | null;
  first_break?: ChainBreak;
  breaks: ChainBreak[];
  receipt_checks: ReceiptCheck[];
  export_checks: ExportCheck[];
}

/** A (seq, hash) pair the verifier already trusts: a verified RFC 3161 checkpoint or a head seen before. */
export interface TrustedPoint {
  seq: number;
  hash: string;
}

export interface VerifyChainOptions {
  /** The authority's pinned JWKS (fetched from jwks_uri by the caller, or pinned in config). */
  jwks: Jwks;
  /** Keys for approver signatures. Defaults to `jwks`. */
  approverJwks?: Jwks;
  /**
   * Required. Kids allowed to sign receipts (DECISIONS #10: receipts have their own kid). Being in
   * the JWKS is not enough; an empty list fails every receipt signature (fail closed).
   */
  receiptKids: readonly string[];
  /** Required. Kids allowed to sign approvals; an empty list fails every approver signature. */
  approverKids: readonly string[];
  /** Pin the issuer origin (and so jwks_uri). */
  expectedIssuer?: string;
  /** Pin the chain_id. */
  expectedChainId?: string;
  /** Require the export to start at the genesis (seq 0, prev_hash = 43 'A's). Default true. */
  expectGenesis?: boolean;
  /**
   * With `expectGenesis: false` and no trusted point for the receipt before the first one, accept
   * the export anyway (prev_link "skipped", `anchored: false`). Default false: such an export fails
   * prev_link at index 0, because deleting its first receipts would go unnoticed.
   */
  allowUnanchored?: boolean;
  /** Points the verifier already trusts; catch truncation of the head and anchor partial exports. */
  trustedPoints?: readonly TrustedPoint[];
  maxReceipts?: number;
}

const B64U_43 = /^[A-Za-z0-9_-]{43}$/;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const RECEIPT_ID = /^rcpt_[A-Za-z0-9_-]{8,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Most common value; ties go to `tieBreak` when it is among the leaders, else the first leader seen. */
function vote<T>(values: readonly T[], tieBreak: T | undefined): T | undefined {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | undefined;
  let bestCount = 0;
  let tied = false;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }
  if (tied && tieBreak !== undefined && counts.get(tieBreak) === bestCount) return tieBreak;
  return best;
}

interface PerReceipt {
  index: number;
  seq: number | null;
  receipt_id: string | null;
  hash: string | null;
  checks: ReceiptCheck[];
}

function shapeProblems(receipt: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (typeof receipt.receipt_id !== "string") problems.push("receipt_id");
  if (typeof receipt.chain_id !== "string") problems.push("chain_id");
  if (!isSeq(receipt.seq)) problems.push("seq");
  if (typeof receipt.prev_hash !== "string" || !B64U_43.test(receipt.prev_hash)) problems.push("prev_hash");
  if (typeof receipt.hash !== "string" || !B64U_43.test(receipt.hash)) problems.push("hash");
  if (typeof receipt.event !== "string") problems.push("event");
  if (receipt.synthetic !== true) problems.push("synthetic");
  const signature = receipt.signature;
  if (!isRecord(signature) || typeof signature.kid !== "string" || signature.alg !== "ES256" || typeof signature.jws !== "string") problems.push("signature");
  return problems;
}

/** A name can be cleared only on a list read from its source at most this long before (services/authority/src/sanctions.ts). */
const LIST_TOO_OLD_MS = 48 * 3_600_000;

/** Why a receipt's sanctions result doesn't follow from the list it names; null when it does. */
function sanctionsProblem(record: Record<string, unknown>): string | null {
  const list = record.sanctions_list;
  if (!isRecord(list) || list.source !== "OFAC_SDN" || !["current", "too_old", "missing"].includes(list.status as string)) return "sanctions_list is malformed";
  const codes = [...(Array.isArray(record.reason_codes) ? (record.reason_codes as unknown[]) : []), ...(Array.isArray(record.checks) ? (record.checks as unknown[]).map((c) => (isRecord(c) ? c.reason_code : undefined)) : [])];
  if (codes.includes("OFAC_MATCH") && record.event === "award_made" && record.outcome !== "BLOCK") return "a supplier on the sanctions list was chosen and not blocked";
  if (!codes.includes("OFAC_CLEAR")) return null;
  const age = Date.parse(String(record.recorded_at)) - Date.parse(String(list.checked_at));
  return list.status === "current" && age >= 0 && age <= LIST_TOO_OLD_MS ? null : "the supplier was cleared without a sanctions list read in the 48 hours before";
}

/** Verify a chain export (already parsed; see parseChainExport for untrusted text). */
export async function verifyChain(input: unknown, options: VerifyChainOptions): Promise<ChainVerification> {
  const exportChecks: ExportCheck[] = [];
  const addExport = (check: ExportCheckName, ok: boolean | "skipped", detail?: string): void => {
    const result: CheckResult = ok === "skipped" ? "skipped" : ok ? "pass" : "fail";
    exportChecks.push(detail !== undefined && result !== "pass" ? { scope: "export", check, result, detail } : { scope: "export", check, result });
  };

  const maxReceipts = options.maxReceipts ?? DEFAULT_MAX_RECEIPTS;
  if (!isRecord(input) || !Array.isArray(input.receipts) || input.receipts.length === 0) {
    addExport("shape", false, "not a chain export with a non-empty receipts array");
    return finish([], exportChecks, null, input);
  }
  if (input.receipts.length > maxReceipts) {
    addExport("shape", false, `export has ${input.receipts.length} receipts; the limit is ${maxReceipts}`);
    return finish([], exportChecks, null, input);
  }
  const exp = input as Partial<ChainExport> & Record<string, unknown>;
  const raw = exp.receipts as unknown[];
  const expectGenesis = options.expectGenesis ?? true;

  // Reference chain_id and seq base by vote over the receipts plus the envelope, so one edited value
  // (in a receipt or in the envelope) is blamed on itself rather than on everything else.
  const records = raw.map((r) => (isRecord(r) ? r : undefined));
  const firstChainId = typeof records[0]?.chain_id === "string" ? (records[0].chain_id as string) : undefined;
  const chainIdVotes = records.map((r) => r?.chain_id).filter((v): v is string => typeof v === "string");
  if (typeof exp.chain_id === "string") chainIdVotes.push(exp.chain_id);
  const referenceChainId = vote(chainIdVotes, firstChainId) ?? null;

  let base = 0;
  if (!expectGenesis) {
    const baseVotes = records.map((r, k) => (isSeq(r?.seq) ? (r.seq as number) - k : undefined)).filter((v): v is number => v !== undefined);
    if (isSeq(exp.from_seq)) baseVotes.push(exp.from_seq);
    base = vote(baseVotes, isSeq(records[0]?.seq) ? (records[0].seq as number) : undefined) ?? 0;
  }
  const trusted = options.trustedPoints ?? [];
  const approverJwks = options.approverJwks ?? options.jwks;

  const per: PerReceipt[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const record = records[index];
    const seq = isSeq(record?.seq) ? (record.seq as number) : null;
    const receipt_id = typeof record?.receipt_id === "string" ? (record.receipt_id as string) : null;
    const entry: PerReceipt = { index, seq, receipt_id, hash: null, checks: [] };
    per.push(entry);
    const add = (check: ReceiptCheckName, ok: boolean | "skipped", detail?: string): void => {
      const result: CheckResult = ok === "skipped" ? "skipped" : ok ? "pass" : "fail";
      entry.checks.push(detail !== undefined && result !== "pass" ? { scope: "receipt", index, seq, receipt_id, check, result, detail } : { scope: "receipt", index, seq, receipt_id, check, result });
    };
    if (!record) {
      add("shape", false, "receipt is not a JSON object");
      continue;
    }
    const problems = shapeProblems(record);
    add("shape", problems.length === 0, problems.length ? `malformed or missing: ${problems.join(", ")}` : undefined);
    if (typeof record.hash === "string") entry.hash = record.hash;

    // hash: recompute over JCS(record without hash and signature)
    let payload: string | null = null;
    try {
      payload = canonicalize(unsignedPart(record as unknown as Receipt));
    } catch (err) {
      add("hash", false, `cannot canonicalize the record: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (payload !== null) {
      const recomputed = await sha256B64u(payload);
      add("hash", recomputed === record.hash, recomputed === record.hash ? undefined : "stored hash differs from SHA-256 of the record's JCS bytes");
    }

    // signature: ES256 detached JWS over the same bytes, key by kid from the pinned JWKS
    const signature = record.signature;
    if (payload === null || !isRecord(signature)) {
      add("signature", false, payload === null ? "no signing payload" : "signature is missing");
    } else if (signature.alg !== "ES256") {
      add("signature", false, `signature alg ${JSON.stringify(signature.alg)} is not ES256`);
    } else {
      const outcome = await verifyDetached(signature.jws, payload, options.jwks, signature.kid, options.receiptKids);
      add("signature", outcome.ok, outcome.ok ? undefined : outcome.detail);
    }

    // prev_link: to the stored hash of the receipt before it (or genesis / a trusted anchor)
    if (index === 0) {
      if (expectGenesis) {
        add("prev_link", record.prev_hash === GENESIS_PREV_HASH, record.prev_hash === GENESIS_PREV_HASH ? undefined : "first receipt does not link to the genesis value");
      } else {
        const anchor = trusted.find((point) => point.seq === base - 1);
        if (anchor) add("prev_link", record.prev_hash === anchor.hash, record.prev_hash === anchor.hash ? undefined : `prev_hash differs from the trusted hash of seq ${anchor.seq}`);
        else if (options.allowUnanchored === true) add("prev_link", "skipped", "partial export with no trusted anchor for the receipt before it (allowUnanchored)");
        else add("prev_link", false, `partial export with no trusted anchor for seq ${base - 1}: pass a trusted point, or allowUnanchored to accept it unanchored`);
      }
    } else {
      const before = per[index - 1] as PerReceipt;
      const ok = before.hash !== null && record.prev_hash === before.hash;
      add("prev_link", ok, ok ? undefined : "prev_hash differs from the hash of the receipt before it");
    }

    // seq: the contiguous run base, base+1, ...
    add("seq", seq === base + index, seq === base + index ? undefined : `expected seq ${base + index}, found ${JSON.stringify(record.seq)}`);

    // chain_id
    add("chain_id", record.chain_id === referenceChainId, record.chain_id === referenceChainId ? undefined : `chain_id ${JSON.stringify(record.chain_id)} differs from the chain's ${JSON.stringify(referenceChainId)}`);

    // approved_action_digest and approver signature
    const event = typeof record.event === "string" ? record.event : "";
    const digest = record.approved_action_digest;
    if (digest === undefined) {
      const required = (DIGEST_REQUIRED_EVENTS as readonly string[]).includes(event);
      add("approved_action_digest", required ? false : "skipped", required ? `${event} requires approved_action_digest` : "not carried by this event");
    } else {
      const ok = typeof digest === "string" && B64U_43.test(digest);
      add("approved_action_digest", ok, ok ? undefined : "approved_action_digest is not a base64url SHA-256");
    }
    const approval = record.approver_signature;
    if (approval === undefined) {
      const required = (APPROVER_SIGNATURE_EVENTS as readonly string[]).includes(event);
      add("approver_signature", required ? false : "skipped", required ? `${event} requires approver_signature` : "not carried by this event");
    } else if (!isRecord(approval) || approval.alg !== "ES256" || typeof digest !== "string") {
      add("approver_signature", false, "approver_signature is malformed or has no digest to cover");
    } else {
      const outcome = await verifyDetached(approval.jws, approverSigningPayload(digest), approverJwks, approval.kid, options.approverKids);
      add("approver_signature", outcome.ok, outcome.ok ? undefined : `approver signature over the domain-prefixed approved_action_digest: ${outcome.detail}`);
    }

    // sanctions_list: absent on other events, and on receipts from before the check existed
    if (record.sanctions_list === undefined) add("sanctions_list", "skipped", "not carried by this receipt");
    else {
      const problem = sanctionsProblem(record);
      add("sanctions_list", problem === null, problem ?? undefined);
    }
  }

  // ---- envelope
  addExport("format", exp.format === CHAIN_EXPORT_FORMAT, `format must be ${CHAIN_EXPORT_FORMAT}`);
  addExport("format_version", exp.format_version === CHAIN_EXPORT_FORMAT_VERSION, `format_version must be "${CHAIN_EXPORT_FORMAT_VERSION}"`);
  addExport("contract_version", exp.contract_version === CONTRACT_VERSION, `contract_version must be ${CONTRACT_VERSION}`);
  addExport("synthetic", exp.synthetic === true, "synthetic must be true");
  const issuerOk = typeof exp.issuer === "string" && HTTPS_ORIGIN.test(exp.issuer) && (options.expectedIssuer === undefined || exp.issuer === options.expectedIssuer);
  addExport("issuer", issuerOk, options.expectedIssuer ? `issuer must be ${options.expectedIssuer}` : "issuer must be a bare https origin");
  addExport("jwks_uri", typeof exp.issuer === "string" && exp.jwks_uri === `${exp.issuer}${JWKS_PATH}`, `jwks_uri must be the issuer's ${JWKS_PATH}`);
  const chainIdOk = exp.chain_id === referenceChainId && (options.expectedChainId === undefined || exp.chain_id === options.expectedChainId);
  addExport("chain_id", chainIdOk, options.expectedChainId && exp.chain_id !== options.expectedChainId ? `chain_id must be ${options.expectedChainId}` : "chain_id differs from the receipts' chain_id");
  const fromSeq = exp.from_seq === undefined ? 0 : exp.from_seq;
  addExport("from_seq", fromSeq === base, expectGenesis ? "a full export starts at seq 0" : `from_seq differs from the receipts' first seq ${base}`);
  addExport("length", exp.length === raw.length, `length says ${JSON.stringify(exp.length)} but the export holds ${raw.length} receipts`);
  const last = per[per.length - 1] as PerReceipt;
  addExport("head_hash", typeof exp.head_hash === "string" && exp.head_hash === last.hash, "head_hash differs from the last receipt's hash");
  const lastRecordedAt = records[records.length - 1]?.recorded_at;
  const exportedAtOk = typeof exp.exported_at === "string" && TIMESTAMP.test(exp.exported_at) && (typeof lastRecordedAt !== "string" || exp.exported_at >= lastRecordedAt);
  addExport("exported_at", exportedAtOk, "exported_at is not a UTC timestamp at or after the last receipt");

  const hashAtSeq = (seq: number): string | null | undefined => {
    const position = seq - base;
    const entry = per[position];
    if (!entry || entry.seq !== seq) return undefined;
    return entry.hash;
  };
  if (exp.checkpoints !== undefined) {
    let ok = Array.isArray(exp.checkpoints);
    let detail = "checkpoints is not an array";
    if (Array.isArray(exp.checkpoints)) {
      for (const checkpoint of exp.checkpoints as unknown[]) {
        if (!isRecord(checkpoint) || !isSeq(checkpoint.seq)) {
          ok = false;
          detail = "malformed checkpoint";
          break;
        }
        const at = hashAtSeq(checkpoint.seq);
        if (at === undefined || at !== checkpoint.hash) {
          ok = false;
          detail = at === undefined ? `checkpoint seq ${checkpoint.seq} is not in this export (truncated or missing)` : `checkpoint hash for seq ${checkpoint.seq} differs from the receipt's hash`;
          break;
        }
      }
    }
    addExport("checkpoints", ok, detail);
    addExport("tsa_checkpoint", "skipped", "RFC 3161 tokens are not verified by this package yet (TSA is a Should item)");
  }
  if (exp.external_records !== undefined) {
    const ids = new Set(per.map((p) => p.receipt_id));
    const ok = Array.isArray(exp.external_records) && (exp.external_records as unknown[]).every((record) => isRecord(record) && ids.has(record.receipt_id as string));
    addExport("external_records", ok, "an external record names a receipt that is not in this export");
  }
  for (const point of trusted) {
    if (!expectGenesis && point.seq === base - 1) continue; // used as the anchor above
    const at = hashAtSeq(point.seq);
    const ok = at !== undefined && at === point.hash;
    addExport("trusted_point", ok, at === undefined ? `trusted seq ${point.seq} is not in this export (the chain was truncated or is partial)` : `hash at seq ${point.seq} differs from the trusted hash`);
  }

  return finish(per, exportChecks, referenceChainId, exp);
}

function finish(per: PerReceipt[], exportChecks: ExportCheck[], chainId: string | null, exp: unknown): ChainVerification {
  const breaks: ChainBreak[] = [];
  for (const entry of per) {
    const failed = entry.checks.filter((c) => c.result === "fail");
    if (failed.length === 0) continue;
    const names = failed.map((c) => c.check);
    breaks.push({ scope: "receipt", index: entry.index, seq: entry.seq, receipt_id: entry.receipt_id, checks: names, fields: implicatedFields(names, entry.checks), detail: failed.map((c) => `${c.check}: ${c.detail ?? "failed"}`).join("; ") });
  }
  for (const check of exportChecks) {
    if (check.result !== "fail") continue;
    breaks.push({ scope: "export", index: null, seq: null, receipt_id: null, checks: [check.check], fields: envelopeFields(check.check), detail: check.detail ?? "failed" });
  }
  const last = per[per.length - 1];
  const anchored = per[0]?.checks.some((c) => c.check === "prev_link" && c.result === "pass") ?? false;
  const report: ChainVerification = {
    valid: breaks.length === 0,
    diagnosis: breaks.length === 0 ? "intact" : diagnose(per, exportChecks, exp),
    anchored,
    chain_id: chainId,
    length: per.length,
    head_hash: last?.hash ?? null,
    breaks,
    receipt_checks: per.flatMap((p) => p.checks),
    export_checks: exportChecks
  };
  if (breaks.length > 0) {
    report.reason_code = "RECEIPT_CHAIN_BROKEN";
    report.first_break = breaks[0] as ChainBreak;
  }
  return report;
}

/** Envelope members a failed envelope check points to. jwks_uri is derived from issuer, so either may be the edit. */
function envelopeFields(check: ExportCheckName): string[] {
  if (check === "jwks_uri") return ["issuer", "jwks_uri"];
  if (check === "tsa_checkpoint") return ["checkpoints"];
  if (check === "trusted_point") return ["receipts"];
  return [check];
}

/** Which fields the failing checks at one receipt point to. */
function implicatedFields(failed: ReceiptCheckName[], all: ReceiptCheck[]): string[] {
  const has = (name: ReceiptCheckName): boolean => failed.includes(name);
  if (has("shape")) {
    const detail = all.find((c) => c.check === "shape")?.detail ?? "";
    const named = detail.replace(/^malformed or missing: /, "").split(", ").filter(Boolean);
    return named.length > 0 ? named : ["receipt"];
  }
  const hashFailed = has("hash");
  const signatureFailed = has("signature");
  if (hashFailed && !signatureFailed) return ["hash"];
  if (!hashFailed && signatureFailed) return ["signature"];
  if (!hashFailed && !signatureFailed) {
    // The receipt is exactly as signed; only its place in the chain is wrong (or an approval
    // signature inside it was bad when it was recorded).
    return has("approver_signature") || has("approved_action_digest") ? ["approver_signature"] : has("sanctions_list") ? ["sanctions_list"] : [];
  }
  const fields: string[] = [];
  if (has("seq")) fields.push("seq");
  if (has("prev_link")) fields.push("prev_hash");
  if (has("chain_id")) fields.push("chain_id");
  if (has("approved_action_digest") || has("approver_signature")) fields.push("approved_action_digest", "approver_signature");
  fields.push("signed content");
  return fields;
}

function diagnose(per: PerReceipt[], exportChecks: ExportCheck[], exp: unknown): ChainDiagnosis {
  const anyFailed = (name: ReceiptCheckName): boolean => per.some((p) => p.checks.some((c) => c.check === name && c.result === "fail"));
  const onlyUnanchored = exportChecks.every((c) => c.result !== "fail") && per.every((p) => p.checks.every((c) => c.result !== "fail" || (p.index === 0 && c.check === "prev_link" && /no trusted anchor/.test(c.detail ?? ""))));
  if (onlyUnanchored) return "unanchored";
  if (per.length === 0 || anyFailed("hash") || anyFailed("shape")) return "edited";
  const seqs = per.map((p) => p.seq);
  if (seqs.some((s) => s === null)) return "edited";
  const numbers = seqs as number[];
  const unique = new Set(numbers);
  if (unique.size !== numbers.length) return "inserted";
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  const contiguous = max - min + 1 === numbers.length;
  const sorted = numbers.every((s, i) => i === 0 || s > (numbers[i - 1] as number));
  const claimed = isRecord(exp) ? exp.length : undefined;
  const lengthFailed = exportChecks.some((c) => c.check === "length" && c.result === "fail");
  const headFailed = exportChecks.some((c) => c.check === "head_hash" && c.result === "fail");
  if (lengthFailed && typeof claimed === "number") {
    if (!headFailed && contiguous && sorted && !anyFailed("signature") && !anyFailed("seq") && !anyFailed("prev_link")) return "edited";
    return numbers.length > claimed ? "inserted" : "deleted";
  }
  if (!contiguous) return "deleted";
  if (!sorted) return "reordered";
  if (exportChecks.some((c) => (c.check === "trusted_point" || c.check === "checkpoints") && c.result === "fail")) return "deleted";
  if (anyFailed("seq") && min > 0 && isRecord(exp) && (exp.from_seq ?? 0) === 0) return "deleted";
  return "edited";
}

// ---------------------------------------------------------------- MCP verify_receipt (WS8)

/** The output of MCP `verify_receipt` (contracts mcp/tools.json, MCP 2026-07-28). */
export interface VerifyReceiptOutput {
  valid: boolean;
  receipt_ids: string[];
  checks: { receipt_id: string; check: "hash" | "prev_link" | "signature" | "approver_signature" | "sanctions_list" | "mandate_binding" | "request_binding" | "tsa_checkpoint"; result: CheckResult; detail?: string }[];
  first_break?: string;
  head_hash: string;
  jwks_uri: string;
}

const MCP_CHECK: Record<ReceiptCheckName, VerifyReceiptOutput["checks"][number]["check"]> = {
  shape: "prev_link",
  hash: "hash",
  signature: "signature",
  prev_link: "prev_link",
  seq: "prev_link",
  chain_id: "prev_link",
  approved_action_digest: "approver_signature",
  approver_signature: "approver_signature",
  sanctions_list: "sanctions_list"
};

/**
 * Shape a chain verification as the MCP `verify_receipt` answer for one receipt or every receipt
 * bound to a request ID. `valid` is true only if the whole chain verifies (a break anywhere before
 * a receipt undermines it) and the query matched at least one receipt. mandate_binding is left to
 * the caller (WS8 checks it with @spendwrit/mandates and appends the result).
 */
export function toVerifyReceiptOutput(report: ChainVerification, chain: unknown, query: { receipt_id: string } | { request_id: string }): VerifyReceiptOutput {
  const exp = isRecord(chain) ? chain : {};
  const receipts = Array.isArray(exp.receipts) ? (exp.receipts as unknown[]) : [];
  const matches: { index: number; receipt_id: string; request_id: unknown }[] = [];
  receipts.forEach((r, index) => {
    if (!isRecord(r) || typeof r.receipt_id !== "string" || !RECEIPT_ID.test(r.receipt_id)) return;
    if ("receipt_id" in query ? r.receipt_id === query.receipt_id : r.request_id === query.request_id) matches.push({ index, receipt_id: r.receipt_id, request_id: r.request_id });
  });
  const checks: VerifyReceiptOutput["checks"] = [];
  const clip = (text: string): string => (text.length > 300 ? `${text.slice(0, 297)}...` : text);
  for (const match of matches) {
    const merged = new Map<VerifyReceiptOutput["checks"][number]["check"], { result: CheckResult; details: string[] }>();
    for (const check of report.receipt_checks.filter((c) => c.index === match.index)) {
      const name = MCP_CHECK[check.check];
      const current = merged.get(name) ?? { result: "skipped" as CheckResult, details: [] };
      if (check.result === "fail") current.result = "fail";
      else if (check.result === "pass" && current.result !== "fail") current.result = "pass";
      if (check.result === "fail" && check.detail) current.details.push(check.detail);
      merged.set(name, current);
    }
    for (const [check, value] of merged) {
      checks.push(value.details.length ? { receipt_id: match.receipt_id, check, result: value.result, detail: clip(value.details.join("; ")) } : { receipt_id: match.receipt_id, check, result: value.result });
    }
    if ("request_id" in query) checks.push({ receipt_id: match.receipt_id, check: "request_binding", result: match.request_id === query.request_id ? "pass" : "fail" });
    const tsa = report.export_checks.find((c) => c.check === "tsa_checkpoint");
    checks.push({ receipt_id: match.receipt_id, check: "tsa_checkpoint", result: tsa?.result ?? "skipped", detail: clip(tsa?.detail ?? "no checkpoint in this export") });
  }
  const out: VerifyReceiptOutput = {
    valid: report.valid && matches.length > 0,
    receipt_ids: matches.map((m) => m.receipt_id),
    checks,
    head_hash: typeof exp.head_hash === "string" && B64U_43.test(exp.head_hash) ? exp.head_hash : report.head_hash && B64U_43.test(report.head_hash) ? report.head_hash : GENESIS_PREV_HASH,
    jwks_uri: typeof exp.jwks_uri === "string" ? exp.jwks_uri : ""
  };
  const firstReceiptBreak = report.breaks.find((b) => b.scope === "receipt" && b.receipt_id !== null && RECEIPT_ID.test(b.receipt_id));
  if (firstReceiptBreak?.receipt_id) out.first_break = firstReceiptBreak.receipt_id;
  return out;
}
