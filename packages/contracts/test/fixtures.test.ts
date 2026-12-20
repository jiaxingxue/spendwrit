import { describe, expect, it } from "vitest";
import { SCHEMA_NAMES, type SchemaName } from "../src/schemas.js";
import { describeErrors, fixtureTarget, listFiles, loadSchema, readJson, validatorFor } from "./helpers.js";

const validFiles = listFiles("fixtures/valid");
const invalidFiles = listFiles("fixtures/invalid");

function parsePath(file: string): { schema: SchemaName; fileName: string } {
  const parts = file.split("/");
  const schema = parts[2] as SchemaName;
  const fileName = parts[3] as string;
  if (!SCHEMA_NAMES.includes(schema)) {
    throw new Error(`Fixture ${file} is not under a known schema directory`);
  }
  return { schema, fileName };
}

interface InvalidFile {
  description: string;
  expect: { keyword: string; instancePath: string };
  instance: unknown;
}

describe("golden fixtures", () => {
  it("every schema has at least one valid and one invalid fixture", () => {
    for (const name of SCHEMA_NAMES) {
      expect(validFiles.some((file) => file.startsWith(`fixtures/valid/${name}/`)), `valid ${name}`).toBe(true);
      expect(invalidFiles.some((file) => file.startsWith(`fixtures/invalid/${name}/`)), `invalid ${name}`).toBe(true);
    }
  });

  it.each(validFiles)("%s validates", (file) => {
    const { schema, fileName } = parsePath(file);
    const { def } = fixtureTarget(fileName);
    const validate = validatorFor(schema, def);
    const ok = validate(readJson(file));
    expect(ok, describeErrors(validate.errors)).toBe(true);
  });

  it.each(invalidFiles)("%s fails for its stated reason", (file) => {
    const { schema, fileName } = parsePath(file);
    const { def } = fixtureTarget(fileName);
    const fixture = readJson(file) as InvalidFile;
    expect(fixture.description.length).toBeGreaterThan(0);
    const validate = validatorFor(schema, def);
    expect(validate(fixture.instance)).toBe(false);
    const matched = (validate.errors ?? []).some((error) => error.keyword === fixture.expect.keyword && error.instancePath === fixture.expect.instancePath);
    expect(matched, `expected ${fixture.expect.keyword} at '${fixture.expect.instancePath}', got ${describeErrors(validate.errors)}`).toBe(true);
  });

  it("every fixture carries synthetic: true where its schema allows it", () => {
    for (const file of validFiles) {
      const { schema, fileName } = parsePath(file);
      const { def } = fixtureTarget(fileName);
      const root = loadSchema(schema) as { properties?: Record<string, unknown>; $defs?: Record<string, { properties?: Record<string, unknown> }> };
      const properties = def === undefined ? root.properties : root.$defs?.[def]?.properties;
      if (properties !== undefined && "synthetic" in properties) {
        expect((readJson(file) as { synthetic?: unknown }).synthetic, file).toBe(true);
      }
    }
  });

  it("is built on the judge path: 20 ergonomic chairs under $6,000 by 30 January from Supplier A", () => {
    const requisition = readJson("fixtures/valid/requisition/chairs-assisted.json") as { items: { quantity: number; requirements: string[] }[]; budget_cap: { amount_minor: number; currency: string }; need_by: string };
    expect(requisition.items[0]?.quantity).toBe(20);
    expect(requisition.items[0]?.requirements).toContain("ergonomic");
    expect(requisition.budget_cap).toEqual({ amount_minor: 600000, currency: "USD" });
    expect(requisition.need_by).toBe("2027-01-30");
    const award = readJson("fixtures/valid/award/chairs-supplier-a.json") as { supplier: { merchant_id: string }; total: { amount_minor: number } };
    expect(award.supplier.merchant_id).toBe("spendwrit-supplier-a");
    expect(award.total.amount_minor).toBeLessThanOrEqual(500000);
  });

  it("binds the closed mandate to the signed checkout, award and policy decision", () => {
    const mandate = readJson("fixtures/valid/closed-mandate-claims/chairs-supplier-a.json") as {
      claims: { iat: number; exp: number; checkout_hash: string; spendwrit: { quote_hash: string; policy_decision_digest: string; amount: unknown } };
    };
    const session = readJson("fixtures/valid/checkout-session/chairs-ucp-signed.json") as { signature: { checkout_hash: string }; totals: { total: unknown } };
    const award = readJson("fixtures/valid/award/chairs-supplier-a.json") as { quote_hash: string; policy_decision_digest: string };
    expect(mandate.claims.checkout_hash).toBe(session.signature.checkout_hash);
    expect(mandate.claims.spendwrit.quote_hash).toBe(award.quote_hash);
    expect(mandate.claims.spendwrit.policy_decision_digest).toBe(award.policy_decision_digest);
    expect(mandate.claims.spendwrit.amount).toEqual(session.totals.total);
    expect(mandate.claims.exp - mandate.claims.iat).toBeLessThanOrEqual(1800);
  });

  it("uses one nonce per closed mandate and records it, with both merchants and amounts, on the approve", () => {
    const mandate = readJson("fixtures/valid/closed-mandate-claims/chairs-supplier-a.json") as {
      claims: { spendwrit: { nonce: string; merchant_id: string; amount: unknown; mandate_id: string; request_id: string } };
      key_binding: { claims: { nonce: string } };
    };
    expect(mandate.key_binding.claims.nonce).toBe(mandate.claims.spendwrit.nonce);
    const approved = readJson("fixtures/valid/webhook-decision/chairs-approved.json") as {
      mandate_id: string; request_id: string; nonce: string; expected_merchant_id: string; merchant: { merchant_id: string }; amount: unknown; mandate_amount: unknown;
    };
    expect(approved.mandate_id).toBe(mandate.claims.spendwrit.mandate_id);
    expect(approved.request_id).toBe(mandate.claims.spendwrit.request_id);
    expect(approved.nonce).toBe(mandate.claims.spendwrit.nonce);
    expect(approved.expected_merchant_id).toBe(mandate.claims.spendwrit.merchant_id);
    expect(approved.merchant.merchant_id).toBe(approved.expected_merchant_id);
    expect(approved.mandate_amount).toEqual(mandate.claims.spendwrit.amount);
    expect(approved.amount).toEqual(approved.mandate_amount);
  });

  it("chains receipts: each prev_hash is the previous hash and the head matches", () => {
    const chain = readJson("fixtures/valid/chain-export/chairs-judge-path.json") as { head_hash: string; length: number; receipts: { seq: number; prev_hash: string; hash: string }[] };
    expect(chain.receipts).toHaveLength(chain.length);
    chain.receipts.forEach((receipt, index) => {
      expect(receipt.seq).toBe(index);
      expect(receipt.prev_hash).toBe(index === 0 ? "A".repeat(43) : chain.receipts[index - 1]?.hash);
    });
    expect(chain.head_hash).toBe(chain.receipts[chain.receipts.length - 1]?.hash);
  });
});
