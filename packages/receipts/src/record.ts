/**
 * Receipt records (contracts schemas/receipt.json) and the hash chain.
 *
 * - hash = base64url(SHA-256(JCS(record without `hash` and `signature`))).
 * - prev_hash = the previous record's hash; GENESIS_PREV_HASH (43 'A's) for seq 0.
 * - signature = ES256 detached JWS over the same JCS bytes, header {alg: "ES256", kid}.
 *
 * Because prev_hash and seq are inside the hashed and signed bytes, each receipt commits to the one
 * before it; editing, reordering, deleting or inserting a receipt breaks a hash, a signature, a link
 * or the seq run at that position (see verify.ts).
 */
import { GENESIS_PREV_HASH, type ApprovalCard, type ApproverSignature, type Money, type Receipt, type Sha256B64u, type Timestamp } from "@spendwrit/contracts";
import { canonicalize, sha256B64u } from "@spendwrit/mandates";
import { signDetached, type Es256Signer } from "./jws.js";

export { GENESIS_PREV_HASH };

/** Events that must carry approved_action_digest (receipt.json allOf[0]). */
export const DIGEST_REQUIRED_EVENTS = ["approval_decided", "mandate_issued", "card_minted", "authorization_decided"] as const satisfies readonly Receipt["event"][];
/** Events that must carry approver_signature (receipt.json allOf[1]). */
export const APPROVER_SIGNATURE_EVENTS = ["approval_decided"] as const satisfies readonly Receipt["event"][];

/** What a caller supplies: everything except the chain fields this package fills in. */
export type ReceiptDraft = Omit<Receipt, "chain_id" | "seq" | "prev_hash" | "hash" | "signature">;
/** The hashed and signed part of a receipt. */
export type UnsignedReceipt = Omit<Receipt, "hash" | "signature">;

/** Where the next receipt goes. */
export interface ChainHead {
  chain_id: string;
  /** seq of the next receipt. */
  next_seq: number;
  /** hash of the last receipt, or GENESIS_PREV_HASH for an empty chain. */
  prev_hash: Sha256B64u;
}

export class ReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptError";
  }
}

export function genesisHead(chain_id: string): ChainHead {
  return { chain_id, next_seq: 0, prev_hash: GENESIS_PREV_HASH };
}

export function headAfter(receipt: Receipt): ChainHead {
  return { chain_id: receipt.chain_id, next_seq: receipt.seq + 1, prev_hash: receipt.hash };
}

/** The record without hash and signature (members copied, not mutated). */
export function unsignedPart(receipt: Receipt | UnsignedReceipt): UnsignedReceipt {
  const { hash: _hash, signature: _signature, ...rest } = receipt as Receipt;
  void _hash;
  void _signature;
  return rest;
}

/** JCS (RFC 8785) of the unsigned part: the bytes both the hash and the signature cover. */
export function receiptSigningPayload(receipt: Receipt | UnsignedReceipt): string {
  return canonicalize(unsignedPart(receipt));
}

export async function receiptHash(receipt: Receipt | UnsignedReceipt): Promise<Sha256B64u> {
  return sha256B64u(receiptSigningPayload(receipt));
}

/** Contract rules the schema expresses with if/then, checked before anything is signed. */
export function checkDraft(draft: ReceiptDraft): void {
  if ((draft as { synthetic?: unknown }).synthetic !== true) throw new ReceiptError("receipt must be marked synthetic: true");
  for (const member of ["chain_id", "seq", "prev_hash", "hash", "signature"]) {
    if (Object.prototype.hasOwnProperty.call(draft, member)) throw new ReceiptError(`draft must not set ${member}; the chain fills it in`);
  }
  if ((DIGEST_REQUIRED_EVENTS as readonly string[]).includes(draft.event) && draft.approved_action_digest === undefined) {
    throw new ReceiptError(`${draft.event} requires approved_action_digest`);
  }
  if ((APPROVER_SIGNATURE_EVENTS as readonly string[]).includes(draft.event) && draft.approver_signature === undefined) {
    throw new ReceiptError(`${draft.event} requires approver_signature`);
  }
  if (draft.amount !== undefined && !Number.isSafeInteger(draft.amount.amount_minor)) {
    throw new ReceiptError("amount.amount_minor must be an integer in minor units");
  }
}

/**
 * Seal one receipt onto the chain: fill chain_id, seq and prev_hash from the head, hash the JCS
 * bytes and sign them. Returns the receipt; the new head is headAfter(receipt). The caller (the
 * authority's chain Durable Object, WS4) must append under a single writer so seq has no gaps.
 */
export async function sealReceipt(head: ChainHead, draft: ReceiptDraft, signer: Es256Signer): Promise<Receipt> {
  checkDraft(draft);
  if (!Number.isSafeInteger(head.next_seq) || head.next_seq < 0) throw new ReceiptError("head.next_seq must be a non-negative integer");
  if (head.next_seq === 0 && head.prev_hash !== GENESIS_PREV_HASH) throw new ReceiptError("seq 0 must link to GENESIS_PREV_HASH");
  const unsigned: UnsignedReceipt = { ...draft, chain_id: head.chain_id, seq: head.next_seq, prev_hash: head.prev_hash };
  const payload = receiptSigningPayload(unsigned);
  const hash = await sha256B64u(payload);
  const jws = await signDetached(payload, signer);
  return { ...unsigned, hash, signature: { kid: signer.kid, alg: "ES256", jws } };
}

/** In-memory chain writer (tests, fixtures, the Verifier demo). Production state lives in WS4's DO. */
export class ReceiptChainWriter {
  readonly #receipts: Receipt[] = [];
  #head: ChainHead;

  constructor(
    readonly chain_id: string,
    private readonly signer: Es256Signer
  ) {
    this.#head = genesisHead(chain_id);
  }

  get head(): ChainHead {
    return { ...this.#head };
  }

  get receipts(): readonly Receipt[] {
    return this.#receipts;
  }

  async append(draft: ReceiptDraft): Promise<Receipt> {
    const receipt = await sealReceipt(this.#head, draft, this.signer);
    this.#receipts.push(receipt);
    this.#head = headAfter(receipt);
    return receipt;
  }
}

// ---------------------------------------------------------------- approved action and approver signature

/** Exactly what the approver approved (receipt.json approved_action_digest description). */
export interface ApprovedAction {
  merchant_id: string;
  amount: Money;
  lines: ApprovalCard["signed_fields"]["lines"];
  quote_hash: Sha256B64u;
  decision_digest: Sha256B64u;
}

/** The approved action as shown on the approval card's signed fields and gate. */
export function approvedActionFromCard(card: ApprovalCard): ApprovedAction {
  return {
    merchant_id: card.signed_fields.payee.merchant_id,
    amount: card.signed_fields.amount,
    lines: card.signed_fields.lines,
    quote_hash: card.signed_fields.quote_hash,
    decision_digest: card.gate.decision_digest
  };
}

/** SHA-256 (base64url) of JCS({merchant_id, amount, lines, quote_hash, decision_digest}). */
export async function approvedActionDigest(action: ApprovedAction): Promise<Sha256B64u> {
  return sha256B64u(canonicalize({ merchant_id: action.merchant_id, amount: action.amount, lines: action.lines, quote_hash: action.quote_hash, decision_digest: action.decision_digest }));
}

/**
 * Domain-separation prefix of the approver signature payload. The approver signs this fixed ASCII
 * string followed by the approved_action_digest, never the bare digest, so an approver signature
 * can't be replayed as (or made from) a signature over any other 43-character value or JCS record.
 */
export const APPROVER_SIGNATURE_DOMAIN = "spendwrit/approver_signature/v1:";

/** The exact bytes (UTF-8) an approver signs: APPROVER_SIGNATURE_DOMAIN + approved_action_digest. */
export function approverSigningPayload(digest: Sha256B64u): string {
  return `${APPROVER_SIGNATURE_DOMAIN}${digest}`;
}

/**
 * The approver's detached ES256 JWS over approverSigningPayload(digest): the domain prefix plus the
 * approved_action_digest string (its 43 ASCII characters), so the Verifier can check it from the
 * receipt alone.
 */
export async function signApproval(digest: Sha256B64u, approver: Es256Signer, method: ApproverSignature["method"], signed_at: Timestamp): Promise<ApproverSignature> {
  return { kid: approver.kid, alg: "ES256", method, jws: await signDetached(approverSigningPayload(digest), approver), signed_at };
}
