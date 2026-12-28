// How long the purchase status keeps reading a purchase that has reached its end (public/purchase.js).
import { expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { settled } from "../public/purchase.js";

it("keeps reading a paid purchase for a minute, until its QuickBooks entry is there", () => {
  const paid = (seconds: number, event = "order_confirmed", state = "paid") => settled({ status: { state, updated_at: new Date(Date.now() - seconds * 1000).toISOString() }, summary: { newest_receipt: { event } } });
  expect([paid(5), paid(5, "ledger_synced"), paid(90), paid(5, "checkout_signed", "declined"), settled(undefined)]).toEqual([false, true, true, true, false]);
});
