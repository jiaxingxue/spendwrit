/**
 * Golden round-trip against the frozen contracts fixtures (packages/contracts/fixtures). The
 * fixtures' hashes are real SHA-256 over JCS; their signatures are placeholders, so the verifier
 * must reject those, and accept the same records once re-signed with keys made at test time.
 */
import { describe, expect, it } from "vitest";
import type { ApprovalCard, ChainExport, PolicyOutcome, Receipt } from "@spendwrit/contracts";
import { exportPublicJwk, generateEs256KeyPair } from "@spendwrit/mandates";
import { exportChain, parseChainExport, serializeChainExport } from "./export.js";
import { buildJwks } from "./jwks.js";
import { signDetached } from "./jws.js";
import { ReceiptChainWriter, approvedActionDigest, approvedActionFromCard, receiptHash, receiptSigningPayload, signApproval, type ReceiptDraft } from "./record.js";
import { ajv, assertSchema, readContractJson } from "./test-support.js";
import { toVerifyReceiptOutput, verifyChain } from "./verify.js";

const FIXTURE_PATH = "fixtures/valid/chain-export/chairs-judge-path.json";
const fixture = readContractJson<ChainExport>(FIXTURE_PATH);
const RECEIPT_KID = "authority-receipts-2027-01";
const APPROVER_KID = "approver-mika-2027-01";

async function fixtureKeys() {
  const authority = await generateEs256KeyPair();
  const approver = await generateEs256KeyPair();
  const jwks = buildJwks([await exportPublicJwk(authority.publicKey, { kid: RECEIPT_KID }), await exportPublicJwk(approver.publicKey, { kid: APPROVER_KID })]);
  return { authority: { kid: RECEIPT_KID, privateKey: authority.privateKey }, approver: { kid: APPROVER_KID, privateKey: approver.privateKey }, jwks };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("contracts fixtures: hashing", () => {
  it("recomputes every fixture receipt hash and link exactly", async () => {
    let prev = "A".repeat(43);
    for (const receipt of fixture.receipts) {
      expect(await receiptHash(receipt)).toBe(receipt.hash);
      expect(receipt.prev_hash).toBe(prev);
      prev = receipt.hash;
    }
    expect(fixture.head_hash).toBe(prev);
    for (const file of ["genesis-requisition-created", "approval-decided"]) {
      const single = readContractJson<Receipt>(`fixtures/valid/receipt/${file}.json`);
      expect(await receiptHash(single)).toBe(single.hash);
    }
  });

  it("recomputes approved_action_digest from the approval card fixture and the award decision", async () => {
    const card = readContractJson<ApprovalCard>("fixtures/valid/approval-card/chairs-manager.json");
    const outcome = readContractJson<PolicyOutcome>("fixtures/valid/policy-outcome/chairs-award.json");
    expect(card.gate.decision_digest).toBe(outcome.decision_digest);
    const approval = fixture.receipts.find((r) => r.event === "approval_decided") as Receipt;
    expect(await approvedActionDigest(approvedActionFromCard(card))).toBe(approval.approved_action_digest);
  });
});

describe("contracts fixtures: signatures", () => {
  it("rejects the fixtures' placeholder signatures, receipt by receipt, while hashes and links pass", async () => {
    const { jwks } = await fixtureKeys();
    const report = await verifyChain(fixture, { jwks });
    expect(report.valid).toBe(false);
    expect(report.reason_code).toBe("RECEIPT_CHAIN_BROKEN");
    for (const check of report.receipt_checks) {
      if (check.check === "signature" || check.check === "approver_signature") {
        if (check.result !== "skipped") expect(check.result).toBe("fail");
      } else if (check.result !== "skipped") {
        expect(check, `${check.check} at ${check.index}`).toMatchObject({ result: "pass" });
      }
    }
    expect(report.first_break).toMatchObject({ scope: "receipt", index: 0, receipt_id: "rcpt_chairs_0001", fields: ["signature"] });
    expect(report.export_checks.every((c) => c.result !== "fail")).toBe(true);
  });

  it("re-signing the receipts keeps every fixture hash; only the placeholder approver signature is then flagged", async () => {
    const keys = await fixtureKeys();
    const resigned = clone(fixture);
    for (const receipt of resigned.receipts) {
      receipt.signature = { kid: RECEIPT_KID, alg: "ES256", jws: await signDetached(receiptSigningPayload(receipt), keys.authority) };
    }
    expect(resigned.receipts.map((r) => r.hash)).toEqual(fixture.receipts.map((r) => r.hash));
    assertSchema("chain-export", resigned);
    const report = await verifyChain(resigned, { jwks: keys.jwks, receiptKids: [RECEIPT_KID], approverKids: [APPROVER_KID], expectedIssuer: fixture.issuer, expectedChainId: fixture.chain_id });
    expect(report.breaks).toHaveLength(1);
    expect(report.first_break).toMatchObject({ index: 2, receipt_id: "rcpt_approval_0001", checks: ["approver_signature"], fields: ["approver_signature"] });
  });

  it("re-sealing the fixture drafts with a real approver signature verifies end to end and matches the schema", async () => {
    const keys = await fixtureKeys();
    const writer = new ReceiptChainWriter(fixture.chain_id, keys.authority);
    for (const receipt of fixture.receipts) {
      const { chain_id: _c, seq: _s, prev_hash: _p, hash: _h, signature: _sig, ...draft } = clone(receipt);
      void [_c, _s, _p, _h, _sig];
      const body = draft as ReceiptDraft;
      if (body.approver_signature) {
        body.approver_signature = await signApproval(body.approved_action_digest as string, keys.approver, body.approver_signature.method, body.approver_signature.signed_at);
      }
      await writer.append(body);
    }
    // Receipts before the approval are byte-identical to the fixture, so their hashes are too.
    expect(writer.receipts[0]?.hash).toBe(fixture.receipts[0]?.hash);
    expect(writer.receipts[1]?.hash).toBe(fixture.receipts[1]?.hash);
    const exported = exportChain({ issuer: fixture.issuer, receipts: writer.receipts, exported_at: fixture.exported_at, external_records: [] });
    for (const receipt of exported.receipts) assertSchema("receipt", receipt);
    assertSchema("chain-export", exported);
    const report = await verifyChain(exported, { jwks: keys.jwks, receiptKids: [RECEIPT_KID], approverKids: [APPROVER_KID], expectedIssuer: fixture.issuer, expectedChainId: fixture.chain_id });
    expect(report).toMatchObject({ valid: true, diagnosis: "intact", breaks: [], length: 3, head_hash: exported.head_hash });
  });
});

describe("contracts fixtures: export format round trip", () => {
  it("exportChain rebuilds the fixture envelope exactly from its receipts", () => {
    const rebuilt = exportChain({ issuer: fixture.issuer, receipts: fixture.receipts, exported_at: fixture.exported_at, external_records: [] });
    expect(rebuilt).toEqual(fixture);
  });

  it("parse → serialize → parse is lossless and stays schema-valid", () => {
    const text = serializeChainExport(fixture);
    const parsed = parseChainExport(text);
    expect(parsed).toEqual(fixture);
    assertSchema("chain-export", parsed);
    expect(serializeChainExport(parsed as ChainExport)).toBe(text);
  });

  it("the MCP verify_receipt answer matches the contract outputSchema (valid and broken chains)", async () => {
    const tools = readContractJson<{ tools: { name: string; outputSchema: object }[] }>("mcp/tools.json");
    const schema = tools.tools.find((t) => t.name === "verify_receipt")?.outputSchema as object;
    const validate = ajv.compile(schema);
    const keys = await fixtureKeys();
    const broken = await verifyChain(fixture, { jwks: keys.jwks });
    for (const query of [{ request_id: fixture.receipts[0]?.request_id as string }, { receipt_id: "rcpt_approval_0001" }]) {
      const out = toVerifyReceiptOutput(broken, fixture, query);
      expect(validate(out), ajv.errorsText(validate.errors)).toBe(true);
      expect(out.valid).toBe(false);
      expect(out.first_break).toBe("rcpt_chairs_0001");
    }
    const byRequest = toVerifyReceiptOutput(broken, fixture, { request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" });
    expect(byRequest.receipt_ids).toEqual(["rcpt_chairs_0001", "rcpt_precheck_0001"]);
    const none = toVerifyReceiptOutput(broken, fixture, { receipt_id: "rcpt_not_in_chain" });
    expect(none).toMatchObject({ valid: false, receipt_ids: [], checks: [] });
    expect(validate(none)).toBe(true);
  });
});

describe("contracts fixtures: invalid receipts and exports", () => {
  const cases = [
    { file: "fixtures/invalid/receipt/approval-without-action-digest.json", check: "approved_action_digest" },
    { file: "fixtures/invalid/receipt/approval-without-approver-signature.json", check: "approver_signature" },
    { file: "fixtures/invalid/receipt/short-prev-hash.json", check: "shape" }
  ];
  for (const { file, check } of cases) {
    it(`${file.split("/").pop()} fails ${check}`, async () => {
      const { instance } = readContractJson<{ instance: Receipt }>(file);
      const keys = await fixtureKeys();
      const single = { ...clone(fixture), receipts: [instance], length: 1, head_hash: instance.hash, from_seq: instance.seq };
      const report = await verifyChain(single, { jwks: keys.jwks, expectGenesis: instance.seq === 0 });
      expect(report.valid).toBe(false);
      expect(report.first_break?.index).toBe(0);
      expect(report.first_break?.checks).toContain(check);
    });
  }

  it("an unknown format_version is refused at the envelope", async () => {
    const { instance } = readContractJson<{ instance: unknown }>("fixtures/invalid/chain-export/unknown-format-version.json");
    const keys = await fixtureKeys();
    const report = await verifyChain(instance, { jwks: keys.jwks });
    expect(report.breaks.find((b) => b.scope === "export")).toMatchObject({ checks: ["format_version"], fields: ["format_version"] });
  });
});
