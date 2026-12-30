/**
 * Demo tests: a visitor asks for ONE purchase of their own in which Supplier C misbehaves, to see it
 * caught.
 *
 *   overcharge     Supplier C asks the card for $1.00 more than the mandate. Our webhook decides, as always.
 *   supplier_note  Supplier C's quote carries a note that tries to give instructions. J5 screens it, as always.
 *   payout_change  Supplier C signs other payout details than before. The purchase waits for the owner, as always.
 *
 * - The test belongs to the purchase: it is stored with it when it is created, and nothing can add it
 *   later. It is never a setting of a demo run, a session or a supplier.
 * - No rule, limit or check reads it. It only tells Supplier C what to do, in the request this
 *   authority signs (http-suppliers.ts), and puts a check named after it on the purchase's first receipt.
 * - DEMO_TESTS = "on" turns it on. Otherwise a test is refused, never bought as a normal purchase.
 * - Only Supplier C stocks these two items, so it wins them without any help.
 */
import type { SpendRow } from "./store.js";

/** On the visitor's create request, and on our signed requests to Supplier C. */
export const DEMO_TEST_HEADER = "spendwrit-demo-test";

export const DEMO_TESTS = { overcharge: /\bpaper\b/i, supplier_note: /\bflour\b/i, payout_change: /\bflour\b/i } as const;
export type DemoTest = keyof typeof DEMO_TESTS;

/** The check on the requisition_created receipt that says, signed, that this purchase was a test. */
export const demoTestCheck = (test: DemoTest) => ({ check: `demo.supplier_c_${test}_test`, result: "pass" as const });

export const isDemoTest = (value: unknown): value is DemoTest => typeof value === "string" && Object.hasOwn(DEMO_TESTS, value);

/** A test buys one of its own item and nothing else, so it can't be attached to another purchase. */
export function fitsTest(test: DemoTest, items: readonly { description: string; quantity: number }[]): boolean {
  return items.length === 1 && items[0]!.quantity === 1 && DEMO_TESTS[test].test(items[0]!.description);
}

/**
 * Would the split checks look at this test together with an earlier purchase of the same kind? The
 * checks stay as they are; the visitor is asked to reset first. A declined purchase is not spend, so
 * the overcharge test can be repeated.
 */
export function needsReset(categories: readonly string[], cap_minor: number, spend: readonly SpendRow[], staff_max_minor: number): boolean {
  const together = spend.reduce((sum, s) => sum + s.amount_minor, cap_minor);
  return together > staff_max_minor && spend.some((s) => s.categories.some((c) => categories.includes(c)));
}
