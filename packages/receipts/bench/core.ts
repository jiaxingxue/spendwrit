/**
 * Shared benchmark workload (local only; never deployed). Throwaway keys are generated at run time.
 * A synthetic receipt is the size of the judge-path approval receipt (checks, digest, approver
 * signature, version tuple).
 */
import { exportPublicJwk, generateEs256KeyPair } from "@spendwrit/mandates";
import type { ChainExport, Receipt } from "@spendwrit/contracts";
import { clearKeyCache } from "../src/jws.js";
import { ReceiptChainWriter, buildJwks, exportChain, genesisHead, sealReceipt, signApproval, verifyChain, type Es256Signer, type Jwks, type ReceiptDraft } from "../src/index.js";

export interface Workload {
  signer: Es256Signer;
  jwks: Jwks;
  draft: ReceiptDraft;
  chain50: ChainExport;
  chain1: ChainExport;
}

export async function setup(): Promise<Workload> {
  const authority = await generateEs256KeyPair();
  const approver = await generateEs256KeyPair();
  const jwks = buildJwks([await exportPublicJwk(authority.publicKey, { kid: "authority-receipts-bench" }), await exportPublicJwk(approver.publicKey, { kid: "approver-bench" })]);
  const signer = { kid: "authority-receipts-bench", privateKey: authority.privateKey };
  const digest = "6omp9Qpo2cP9ryrQqlFLFm2VIOg9VY7ZzdryvHWB-5k";
  const draft: ReceiptDraft = {
    receipt_id: "rcpt_bench_000001",
    request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
    event: "approval_decided",
    actor: { actor_id: "usr_manager_mika", role: "manager" },
    subject: { requisition_id: "req_chairs_0001", award_id: "awd_chairs_0001", card_id: "apc_chairs_0001" },
    amount: { amount_minor: 478080, currency: "USD" },
    outcome: "NEEDS_MANAGER",
    reason_codes: ["APPROVAL_GRANTED"],
    checks: [
      { check: "sod.approver_not_requester", result: "pass" },
      { check: "approval.digest_current", result: "pass" },
      { check: "approval.step_up", result: "skipped" }
    ],
    approved_action_digest: digest,
    approver_signature: await signApproval(digest, { kid: "approver-bench", privateKey: approver.privateKey }, "inbox", "2027-01-12T17:40:00Z"),
    versions: { policy_version: "policy-1.0.0", model_version: "jev-prompts-1.0.0", runtime_version: "authority-0.1.0+0000000", contract_version: "1.0.0" },
    recorded_at: "2027-01-12T17:40:00Z",
    synthetic: true
  };
  const writer = new ReceiptChainWriter("chn_bench", signer);
  for (let i = 0; i < 50; i += 1) await writer.append({ ...draft, receipt_id: `rcpt_bench_${String(i).padStart(6, "0")}` });
  const chain50 = exportChain({ issuer: "https://spendwrit-buyer.pages.dev", receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" });
  const chain1 = exportChain({ issuer: "https://spendwrit-buyer.pages.dev", receipts: writer.receipts.slice(0, 1) as Receipt[], exported_at: "2027-01-12T18:00:00Z" });
  return { signer, jwks, draft, chain50, chain1 };
}

const KIDS = { receiptKids: ["authority-receipts-bench"], approverKids: ["approver-bench"] } as const;

/** One unit of work per op; returns something so the call is not optimised away. */
export async function runOp(w: Workload, op: string): Promise<number> {
  switch (op) {
    case "seal":
      return (await sealReceipt(genesisHead("chn_bench"), w.draft, w.signer)).hash.length;
    case "verify-50":
      // Key import is cached by key thumbprint, as in a Worker isolate that has seen the JWKS before.
      return (await verifyChain(w.chain50, { jwks: w.jwks, ...KIDS })).valid ? 1 : 0;
    case "verify-1-cold":
      // An empty key cache forces the key imports a first request pays.
      clearKeyCache();
      return (await verifyChain(w.chain1, { jwks: w.jwks, ...KIDS })).valid ? 1 : 0;
    default:
      return 0;
  }
}
