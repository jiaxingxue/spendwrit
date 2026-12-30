// Supplier tests: a visitor asks to see Supplier C misbehave on one purchase of their own. A button in
// the guided demo arms one test. It then goes with the next request the visitor confirms, and only if
// that request is the test's own item and its write dialog said that it is a test. Any other request
// is a normal purchase. The authority checks the same again and keeps the test with that purchase.

/** Sent with the visitor's create request (services/authority/src/demo-tests.ts). */
export const DEMO_TEST_HEADER = "spendwrit-demo-test";

/** `prompt` must match the scripted fallback's (functions/llm GUIDED_PROMPTS). `item` as in demo-tests.ts. */
export const DEMO_TESTS = {
  overcharge: {
    prompt: "1 box of copy paper under $50 by 30 January",
    item: /\bpaper\b/i,
    dialog: "Test: if Supplier C wins this purchase, it will try to charge $1.00 more than you allowed. The charge should be declined.",
    label: "This purchase was set up as a test in which Supplier C charges $1.00 more than the approved amount.",
  },
  supplier_note: {
    prompt: "1 sack of bread flour under $60 by 30 January",
    item: /\bflour\b/i,
    dialog: "Test: Supplier C will add a note to its quote that tries to give instructions. The note must not change the purchase.",
    label: "This purchase was set up as a test in which Supplier C sends a note that tries to give instructions.",
  },
  payout_change: {
    prompt: "1 sack of bread flour under $60 by 30 January",
    item: /\bflour\b/i,
    dialog: "Test: if Supplier C wins this purchase, it will ask to be paid somewhere new. The purchase should wait until the owner confirms the change.",
    label: "This purchase was set up as a test in which Supplier C changes its payout details.",
  },
};

/** The dialog must open within this time of pressing the button; after that a request is a normal one. */
const ARMED_MS = 3 * 60_000;

const fits = (test, { items }) => Array.isArray(items) && items.length === 1 && items[0].quantity === 1 && DEMO_TESTS[test].item.test(items[0].description);

export function demoTests(now = () => Date.now()) {
  let armed = null; // { test, at }
  const shown = new Map(); // a request's arguments → the test its dialog named, until it is sent or shown again
  let listen = () => {};
  return {
    arm(test) { armed = { test, at: now() }; },
    /** Nothing more becomes a test. A dialog that already said "Test:" still sends what it said. */
    disarm() { armed = null; },
    /** The test line for the dialog of a create request with these arguments, or null for a normal purchase. */
    say(args) {
      const test = armed && now() - armed.at <= ARMED_MS && fits(armed.test, args) ? armed.test : null;
      if (test) shown.set(JSON.stringify(args), test); else shown.delete(JSON.stringify(args));
      return test && DEMO_TESTS[test].dialog;
    },
    /** The test to send with a confirmed request: exactly what its dialog said. Used once. */
    take(args) {
      const test = shown.get(JSON.stringify(args)) ?? null;
      if (test) { armed = null; shown.delete(JSON.stringify(args)); }
      return test;
    },
    /** Told the authority's answer, or { ok: false, reason }, once the authority has answered a test request. */
    onAnswer(fn) { listen = fn; },
    answered(test, answer) { listen(test, answer); },
  };
}

/** The page's one instance, shared by the guided demo and the site's actions. */
export const pageTests = demoTests();
