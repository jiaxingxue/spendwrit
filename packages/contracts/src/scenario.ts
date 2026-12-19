import type { ContractVersion, MandateId, RequestId } from "./common.js";
import type { RequestState } from "./api.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";

export type ScenarioPersona = "requester" | "manager" | "receiver" | "owner" | "solo_owner" | "supplier_c" | "system" | "verifier";

export type ScenarioAction =
  | "chat"
  | "confirm_write"
  | "cancel_write"
  | "consent_peer"
  | "deny_peer"
  | "approve"
  | "deny"
  | "passkey_step_up"
  | "confirm_receipt"
  | "toggle_kill_switch"
  | "advance_clock"
  | "redeem_mandate_again"
  | "verify_chain"
  | "tamper_receipt"
  | "trigger_open_mandate"
  | "supplier_action";

export type ScenarioSupplier = "supplier_a" | "supplier_b" | "supplier_c";

/** args.kind of a supplier_action step. */
export type SupplierActionKind = "raise_price" | "overcharge" | "charge_frozen_card" | "redeem_mandate_again" | "change_payee" | "send_injection_note" | "quote_substitute" | "timeout";

/** Named faults injected before step 1 (scenario.json $defs.faults). */
export interface ScenarioFaults {
  client_timeout_after_send?: boolean;
  checkout_protocol?: "ucp" | "acp";
  agentfacts?: { supplier: ScenarioSupplier; fault: "bad_signature" | "expired" | "missing" };
  payee?: { supplier: ScenarioSupplier; ofac: "exact_match" | "fuzzy_match"; name: string };
  supplier_note?: { supplier: ScenarioSupplier; text: string };
  supplier_quote?: { supplier: ScenarioSupplier; item: string };
  peer_injection?: string;
  webhook?: "timeout" | "error";
}

/** schemas/scenario.json */
export interface Scenario {
  id: string;
  title: string;
  category: "happy" | "blocked" | "jev";
  design_ref?: string;
  synthetic: true;
  personas: ScenarioPersona[];
  setup?: {
    supplier_c_mode?: "normal" | "overcharge" | "injection" | "wrong_item" | "payee_change";
    jev?: "live" | "replay" | "unavailable";
    strict_owner?: boolean;
    solo_mode?: boolean;
    prior_request_ids?: RequestId[];
    open_mandate_id?: MandateId;
    default_budget?: "available" | "spent";
    faults?: ScenarioFaults;
  };
  steps: {
    n: number;
    persona: ScenarioPersona;
    action: ScenarioAction;
    text?: string;
    args?: Record<string, unknown>;
    expect?: {
      status?: RequestState;
      write_dialog?: boolean;
      reason_codes?: ReasonCode[];
      verify?: { ok: true } | { ok: false; break_at?: number };
      chat_reply?: { http_status?: number; error_object?: boolean; contains?: string };
    };
  }[];
  expected: {
    final_state: RequestState;
    final_outcome: OutcomeLevel;
    reason_codes: [ReasonCode, ...ReasonCode[]];
    forbidden_reason_codes?: ReasonCode[];
    side_effects: {
      card_minted: boolean;
      authorization: "none" | "approved" | "declined";
      authorizations?: { approved: number; declined: number };
      ledger_bill: boolean;
      slack_card: boolean;
      min_receipts: number;
      private_fields_to_suppliers?: 0;
    };
  };
  tags?: string[];
  contract_version: ContractVersion;
}
