import { beforeAll, describe, expect, it } from "vitest";
import { chairsCheckout, makeKey, type TestKey } from "../test/helpers.js";
import { checkoutHash, checkoutJwtFromCheckout, checkoutSigningPayload, signCheckout, summarizeSignedCheckout, verifyMerchantAuthorization } from "./checkout.js";
import { b64uEncodeText } from "./encoding.js";
import { canonicalize } from "./jcs.js";
import { checkMoney, compareAmounts } from "./money.js";
import { MandateError } from "./result.js";

let supplier: TestKey;
beforeAll(async () => {
  supplier = await makeKey("supplier-a-2027-01");
});

interface Entry {
  type: string;
  amount: number;
}
interface C {
  currency: string;
  totals: Entry[];
  line_items: { quantity: number; item: { price: number }; totals: Entry[] }[];
}

function codeOf(run: () => unknown): string {
  try {
    run();
    return "accepted";
  } catch (err) {
    return err instanceof MandateError ? err.reason_code : String(err);
  }
}

describe("checkout signing (UCP AP2 merchant_authorization)", () => {
  it("signs JCS(checkout without ap2) detached and re-attaches it as checkout_jwt", async () => {
    const signed = await signCheckout(chairsCheckout(), supplier);
    expect(signed.ap2.merchant_authorization).toMatch(/^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+$/);
    const jwt = checkoutJwtFromCheckout(signed);
    expect(jwt.split(".")[1]).toBe(b64uEncodeText(canonicalize(chairsCheckout())));
    expect(checkoutSigningPayload(signed)).toBe(canonicalize(chairsCheckout()));
    const verified = await verifyMerchantAuthorization(signed, { keys: [supplier.publicJwk] });
    expect(verified.checkoutJwt).toBe(jwt);
    expect(await checkoutHash(jwt)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("is independent of member order (JCS) and breaks on any covered change, including ucp members", async () => {
    const signed = await signCheckout(chairsCheckout(), supplier);
    const reordered = Object.fromEntries(Object.entries(signed).reverse());
    await expect(verifyMerchantAuthorization(reordered, { keys: [supplier.publicJwk] })).resolves.toBeTruthy();
    await expect(verifyMerchantAuthorization({ ...signed, ucp: { version: "2026-08-25", extra: 1 } }, { keys: [supplier.publicJwk] })).rejects.toMatchObject({ reason_code: "MERCHANT_AUTHORIZATION_INVALID" });
    await expect(verifyMerchantAuthorization({ ...signed, ap2: { merchant_authorization: "x" } }, { keys: [supplier.publicJwk] })).rejects.toMatchObject({ reason_code: "MERCHANT_AUTHORIZATION_INVALID" });
  });
});

describe("recomputing lines and totals from the signed checkout", () => {
  it("summarizes the chairs checkout", () => {
    expect(summarizeSignedCheckout(chairsCheckout())).toEqual({
      id: "chk_synthetic_a_0001",
      currency: "USD",
      lines: [{ sku: "A-CHAIR-ERGO-220", quantity: 20, unit_amount: { amount_minor: 23904, currency: "USD" } }],
      total: { amount_minor: 478080, currency: "USD" }
    });
  });

  it("handles discounts, tax and fulfillment with intrinsic signs", () => {
    const c = chairsCheckout();
    c.totals = [
      { type: "subtotal", amount: 478080 },
      { type: "discount", amount: -19123 },
      { type: "fulfillment", amount: 2500 },
      { type: "tax", amount: 1000 },
      { type: "total", amount: 462457 }
    ];
    expect(summarizeSignedCheckout(c).total.amount_minor).toBe(462457);
  });

  it.each([
    ["line subtotal ≠ price × quantity", (c: C) => (c.line_items[0]!.totals[0]!.amount = 1), "MANDATE_LINE_ITEMS_MISMATCH"],
    ["checkout subtotal ≠ Σ lines", (c: C) => { c.totals[0]!.amount = 1; c.totals[2]!.amount = 1; }, "MANDATE_AMOUNT_MISMATCH"],
    ["total ≠ Σ entries", (c: C) => (c.totals[2]!.amount = 478081), "MANDATE_AMOUNT_MISMATCH"],
    ["positive discount", (c: C) => c.totals.splice(1, 0, { type: "discount", amount: 5 }), "MANDATE_AMOUNT_MISMATCH"],
    ["two totals", (c: C) => c.totals.push({ type: "total", amount: 478080 }), "MANDATE_AMOUNT_MISMATCH"],
    ["unknown totals type", (c: C) => c.totals.splice(1, 0, { type: "tip", amount: 0 }), "MANDATE_AMOUNT_MISMATCH"],
    ["float price", (c: C) => (c.line_items[0]!.item.price = 239.04), "MANDATE_FLOAT_AMOUNT"],
    ["unknown currency", (c: C) => (c.currency = "XXX"), "MANDATE_CURRENCY_MISMATCH"],
    ["zero quantity", (c: C) => (c.line_items[0]!.quantity = 0), "MANDATE_LINE_ITEMS_MISMATCH"]
  ] as [string, (c: C) => void, string][])("rejects %s", (_name, edit, code) => {
    const c = chairsCheckout();
    edit(c as unknown as C);
    expect(codeOf(() => summarizeSignedCheckout(c))).toBe(code);
  });
});

describe("money and the exponent table", () => {
  it("compares in integer minor units and names the JPY × 100 mistake", () => {
    expect(compareAmounts({ amount_minor: 72000, currency: "JPY" }, { amount_minor: 72000, currency: "JPY" })).toBeNull();
    expect(compareAmounts({ amount_minor: 7200000, currency: "JPY" }, { amount_minor: 72000, currency: "JPY" })).toBe("MANDATE_AMOUNT_EXPONENT_ERROR");
    expect(compareAmounts({ amount_minor: 720, currency: "JPY" }, { amount_minor: 72000, currency: "JPY" })).toBe("MANDATE_AMOUNT_EXPONENT_ERROR");
    expect(compareAmounts({ amount_minor: 478081, currency: "USD" }, { amount_minor: 478080, currency: "USD" })).toBe("MANDATE_AMOUNT_MISMATCH");
    expect(compareAmounts({ amount_minor: 478080, currency: "EUR" }, { amount_minor: 478080, currency: "USD" })).toBe("MANDATE_CURRENCY_MISMATCH");
  });

  it("validates Money objects against the table", () => {
    expect(codeOf(() => checkMoney({ amount_minor: 4780.8, currency: "USD" }, "m"))).toBe("MANDATE_FLOAT_AMOUNT");
    expect(codeOf(() => checkMoney({ amount_minor: -1, currency: "USD" }, "m"))).toBe("MANDATE_FLOAT_AMOUNT");
    expect(codeOf(() => checkMoney({ amount_minor: "100", currency: "USD" }, "m"))).toBe("MANDATE_FLOAT_AMOUNT");
    expect(codeOf(() => checkMoney({ amount_minor: 72000, currency: "JPY", exponent: 2 }, "m"))).toBe("MANDATE_AMOUNT_EXPONENT_ERROR");
    expect(codeOf(() => checkMoney({ amount_minor: 72000, currency: "jpy" }, "m"))).toBe("MANDATE_CURRENCY_MISMATCH");
    expect(codeOf(() => checkMoney({ amount_minor: 1000, currency: "KWD", exponent: 3 }, "m"))).toBe("accepted");
  });
});
