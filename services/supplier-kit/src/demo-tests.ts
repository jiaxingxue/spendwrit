/**
 * Supplier C's misbehaviour for ONE request, at the buyer's own request: a visitor of the buyer's
 * guided demo asked to see it caught. The deployment-wide MISBEHAVIOUR setting is separate and stays off.
 *
 *   spendwrit-demo-test: overcharge      only on completing a checkout
 *   spendwrit-demo-test: supplier_note   only on a quote request
 *   spendwrit-demo-test: payout_change   only on a reading of its payout details
 *
 * It counts only on a request the buyer signed with this header among the covered components
 * (admission.ts requires that whenever the header is there), only on Supplier C, and only where
 * DEMO_TESTS is "on". Anything else with the header is refused, never served as a normal request.
 */
import type { KitDeps } from "./deps.js";
import type { MisbehaviourMode } from "./misbehaviour.js";

export const DEMO_TEST_HEADER = "spendwrit-demo-test";
const MODES = { quote: { supplier_note: "send_injection_note" }, complete: { overcharge: "overcharge" }, payout: { payout_change: "change_payee" } } as const satisfies Record<string, Record<string, MisbehaviourMode>>;

/** The deps for this one request, or null when its test must be refused. Call after admission. */
export function forDemoTest(deps: KitDeps, request: Request, step: keyof typeof MODES | null): KitDeps | null {
  const asked = request.headers.get(DEMO_TEST_HEADER);
  if (asked === null) return deps;
  const modes: Record<string, MisbehaviourMode> = step ? MODES[step] : {};
  if (!deps.demoTests || !deps.config.may_misbehave || !Object.hasOwn(modes, asked)) return null;
  return { ...deps, misbehaviour: new Set([...deps.misbehaviour, modes[asked]!]) };
}
