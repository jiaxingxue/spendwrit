import { describe, expect, it } from "vitest";
import { applyBasisPoints, checkoutUnitPrice, findSku, matchItem, publicCatalogue, volumeRuleFor } from "./catalogue.js";
import { CONFIGS, configFor } from "./configs.js";
import { golden } from "./test-support.js";

const chairs = { description: "Ergonomic office chairs with lumbar support for the bakery office and front desk", requirements: ["ergonomic", "lumbar support", "adjustable height"] };

describe("configs", () => {
  it("match the contracts' golden suppliers exactly (merchant ID, name, origin)", () => {
    const quotes = { a: "signed-quote/chairs-supplier-a.json", b: "signed-quote/chairs-supplier-b.json" } as const;
    for (const [letter, file] of Object.entries(quotes)) {
      expect(CONFIGS[letter as "a" | "b"].supplier).toEqual(golden<{ payload: { supplier: unknown } }>(file).payload.supplier);
    }
    expect(CONFIGS.c.supplier.merchant_id).toBe("spendwrit-supplier-c");
    expect(golden<{ merchant: Record<string, string> }>("authorize-request/chairs-supplier-a.json").merchant).toEqual({ merchant_id: CONFIGS.a.supplier.merchant_id, ...CONFIGS.a.merchant });
  });

  it("label every supplier and catalogue as synthetic and use integer minor units", () => {
    for (const config of Object.values(CONFIGS)) {
      expect(config.supplier.name).toMatch(/\(synthetic\)$/);
      expect(config.merchant.name).toMatch(/SYNTH$/);
      expect(config.payout.account_ref).toMatch(/^SYNTHETIC-/);
      for (const item of config.catalogue) {
        expect(Number.isSafeInteger(item.unit_amount_minor) && item.unit_amount_minor > 0).toBe(true);
        expect(item.sku.startsWith(config.letter.toUpperCase() + "-")).toBe(true);
      }
      expect(publicCatalogue(config)).toMatchObject({ synthetic: true, notice: expect.stringMatching(/Synthetic catalogue/) });
    }
  });

  it("only Supplier C may misbehave, and an unknown config letter throws", () => {
    expect(Object.values(CONFIGS).filter((c) => c.may_misbehave).map((c) => c.letter)).toEqual(["c"]);
    expect(() => configFor("d")).toThrow();
    expect(() => configFor(undefined)).toThrow();
  });
});

describe("price rules", () => {
  it("applies basis points with half-up rounding on whole minor units", () => {
    expect(applyBasisPoints(24900, -400)).toBe(23904);
    expect(applyBasisPoints(27100, 500)).toBe(28455);
    expect(applyBasisPoints(5, -1000)).toBe(5); // 4.5 rounds up
    expect(applyBasisPoints(0, 500)).toBe(0);
    expect(() => applyBasisPoints(1.5, 0)).toThrow(RangeError);
    expect(() => applyBasisPoints(-1, 0)).toThrow(RangeError);
    expect(() => applyBasisPoints(100, -10_000)).toThrow(RangeError);
  });

  it("picks the largest volume discount whose minimum is met", () => {
    const rules = [
      { min_quantity: 10, discount_bp: 100 },
      { min_quantity: 20, discount_bp: 400 }
    ];
    expect(volumeRuleFor(rules, 9)).toBeUndefined();
    expect(volumeRuleFor(rules, 10)?.discount_bp).toBe(100);
    expect(volumeRuleFor(rules, 25)?.discount_bp).toBe(400);
  });

  it("prices the golden award: 20 chairs at Supplier A cost 23904 each after the 4% rule", () => {
    const a = configFor("a");
    const chair = findSku(a, "A-CHAIR-ERGO-220")!;
    expect(checkoutUnitPrice(a, chair, 19)).toBe(24900);
    expect(checkoutUnitPrice(a, chair, 20) * 20).toBe(golden<{ total: { amount_minor: number } }>("award/chairs-supplier-a.json").total.amount_minor);
  });
});

describe("matching", () => {
  it("matches the chairs requisition to each supplier's ergonomic chair", () => {
    expect(matchItem(configFor("a"), chairs)?.sku).toBe("A-CHAIR-ERGO-220");
    expect(matchItem(configFor("b"), chairs)?.sku).toBe("B-SEAT-PRO-9");
    expect(matchItem(configFor("c"), chairs)?.sku).toBe("C-CHAIR-ERGO-STD");
  });

  it("honours an explicit SKU only if stocked, and matches nothing it does not sell", () => {
    expect(matchItem(configFor("c"), { description: "Bread flour", requirements: [], sku: "C-FLOUR-BREAD-25KG" })?.sku).toBe("C-FLOUR-BREAD-25KG");
    expect(matchItem(configFor("a"), { description: "Bread flour", requirements: [], sku: "C-FLOUR-BREAD-25KG" })).toBeUndefined();
    expect(matchItem(configFor("a"), { description: "Bread flour, 25 kg sack", requirements: ["bread flour"] })).toBeUndefined();
    expect(matchItem(configFor("b"), { description: "Armchairs", requirements: [] })).toBeUndefined();
  });

  it("breaks ties by requirement score, then lower price, then SKU", () => {
    const c = configFor("c");
    // "stacking chair" makes the basic chair a candidate too; requirements favour the ergonomic one.
    expect(matchItem(c, { description: "stacking chair or office chair", requirements: ["ergonomic"] })?.sku).toBe("C-CHAIR-ERGO-STD");
    expect(matchItem(c, { description: "stacking chair or office chair", requirements: [] })?.sku).toBe("C-CHAIR-BASIC-1");
  });
});
