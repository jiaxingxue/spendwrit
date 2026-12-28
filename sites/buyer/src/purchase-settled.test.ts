// How long the purchase status keeps reading a purchase that has reached its end (public/purchase.js).
import { expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { settled } from "../public/purchase.js";

it("reads a purchase whose goods were confirmed the same way: the books entry may still come", () => {
  const received = (seconds: number, summary = {}) => settled({ status: { state: "goods_received", updated_at: new Date(Date.now() - seconds * 1000).toISOString() }, summary });
  expect([received(5), received(5, { ledger_receipt_id: "rcpt_ledger_0001" }), received(90)]).toEqual([false, true, true]);
});

it("keeps reading a paid purchase for a minute, until its QuickBooks entry is there", () => {
  const paid = (seconds: number, booked = false, state = "paid") => settled({ status: { state, updated_at: new Date(Date.now() - seconds * 1000).toISOString() }, summary: booked ? { ledger_receipt_id: "rcpt_ledger_0001" } : {} });
  expect([paid(5), paid(5, true), paid(90), paid(5, false, "declined"), settled(undefined)]).toEqual([false, true, true, true, false]);
});
