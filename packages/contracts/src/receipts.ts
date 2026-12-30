import type { ActorId, CardNetwork, CardNetworkLabel, CardRef, ContractVersion, DetachedJws, HttpsOrigin, Id, IsoDate, Kid, MandateId, ReceiptId, RequestId, Role, Sha256B64u, Timestamp, VersionTuple } from "./common.js";
import type { Money } from "./money.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";

/** prev_hash of the genesis receipt (seq 0). */
export const GENESIS_PREV_HASH = "A".repeat(43);

export type ReceiptEvent =
  | "requisition_created"
  | "precheck_decided"
  | "quotes_requested"
  | "quote_received"
  | "award_made"
  | "approval_requested"
  | "approval_decided"
  | "checkout_signed"
  | "mandate_issued"
  | "card_minted"
  | "authorization_decided"
  | "order_confirmed"
  | "ledger_synced"
  | "goods_received"
  | "open_mandate_issued"
  | "kill_switch_changed"
  | "outcome_unknown";

export interface ReceiptCheck {
  check: string;
  result: "pass" | "fail" | "skipped";
  reason_code?: ReasonCode;
}

export interface ApproverSignature {
  kid: Kid;
  alg: "ES256";
  method: "inbox" | "slack" | "inbox_passkey";
  jws: DetachedJws;
  signed_at: Timestamp;
}

/** The sanctions list a supplier's name was compared with. The result itself is an OFAC_ reason code. */
export interface SanctionsList {
  source: "OFAC_SDN";
  /** current: read in full from the US Treasury, or its files found unchanged, in the last 48 hours. */
  status: "current" | "too_old" | "missing";
  /** The date the Treasury last changed it, if it said. */
  list_date?: IsoDate;
  /** When it was last read from the Treasury, or its files found unchanged. */
  checked_at?: Timestamp;
  digest?: Sha256B64u;
  /** The Treasury's entry numbers behind a match or near match. Never a name. */
  entries?: number[];
}

/** GET /api/sanctions-list: how old the list in use is, and how far a new one has come. */
export interface SanctionsListStatus extends Omit<SanctionsList, "digest" | "entries"> {
  /** Since checked_at. */
  age_minutes?: number;
  /** How many entries and other names the list in use has. */
  entries?: number;
  other_names?: number;
  /** Attempts that failed since the last complete read, and any call still running. */
  failures: number;
  /** Why the last of them failed. */
  last_error?: string;
  reading?: { started_at: Timestamp; entries: number; other_names: number; part_bytes: number };
}

/** schemas/receipt.json */
export interface Receipt {
  receipt_id: ReceiptId;
  chain_id: Id;
  seq: number;
  prev_hash: Sha256B64u;
  hash: Sha256B64u;
  request_id: RequestId;
  event: ReceiptEvent;
  actor: { actor_id: ActorId; role: Role };
  subject: {
    requisition_id?: Id;
    quote_id?: Id;
    award_id?: Id;
    card_id?: Id;
    decision_id?: Id;
    mandate_id?: MandateId;
    card_ref?: CardRef;
    checkout_session_id?: string;
    authorization_ref?: `iauth_${string}`;
    webhook_record_id?: Id;
    ledger_ref?: `qbo_${string}`;
  };
  amount?: Money;
  outcome?: OutcomeLevel;
  reason_codes?: ReasonCode[];
  checks: ReceiptCheck[];
  approved_action_digest?: Sha256B64u;
  /** SHA-256 of the payout details this step read or confirmed. */
  payout_details_digest?: Sha256B64u;
  approver_signature?: ApproverSignature;
  /** Optional; always paired with its fixed label (see CARD_NETWORK_LABELS). */
  card_network?: CardNetwork;
  card_network_label?: CardNetworkLabel;
  /** On quote_received, award_made, approval_decided and mandate_issued, and on a checkout it stopped: the list behind the supplier's OFAC_ code. */
  sanctions_list?: SanctionsList;
  versions: VersionTuple;
  recorded_at: Timestamp;
  signature: { kid: Kid; alg: "ES256"; jws: DetachedJws };
  synthetic: true;
}

/** schemas/chain-export.json */
export interface ChainExport {
  format: "spendwrit-receipt-chain";
  format_version: "1";
  chain_id: Id;
  issuer: HttpsOrigin;
  jwks_uri: string;
  exported_at: Timestamp;
  from_seq?: number;
  length: number;
  head_hash: Sha256B64u;
  receipts: Receipt[];
  checkpoints?: { seq: number; hash: Sha256B64u; tsa: string; token_b64: string }[];
  external_records?: { receipt_id: ReceiptId; source: "stripe"; ref: `evt_${string}` }[];
  contract_version: ContractVersion;
  synthetic: true;
}
