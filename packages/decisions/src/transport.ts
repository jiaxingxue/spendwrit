/**
 * The live call to the outside AI decision service. The only file in this package that calls out.
 *
 * - Spending is reserved before the call at the most it could cost, then corrected to what was used.
 *   A call that fails or runs out of time keeps the full reservation, so the count can only be high.
 * - No retry: the caller has a purchase waiting, and an unanswered question goes to a person.
 * - Nothing here is logged, and an error never carries the key, the request or the service's reply.
 */
import type { Category, DecisionRequest } from "@spendwrit/contracts";
import { j1Body } from "../prompts/j1.js";
import type { JevRawAnswer } from "./interpret.js";
import type { JevTransport } from "./jev-client.js";
import { NANOS_PER_INPUT_TOKEN, PROVIDER_MODEL, PROVIDER_URL } from "./provider.js";

/** Counts what the service has cost against a fixed total. Amounts are whole billionths of a dollar. */
export interface SpendGuard {
  /** Sets `nanos` aside. False, and nothing set aside, when the total would pass the cap. */
  reserve(nanos: number): Promise<boolean>;
  /** Replaces a reservation with the real cost. */
  settle(reserved: number, actual: number): Promise<void>;
}

export interface ProviderTransportOptions {
  apiKey: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  spend: SpendGuard;
}

/** Tokens the service may add around ours. A token is at least one byte, so bytes bound the rest. */
const OVERHEAD_TOKENS = 2_000;

/** QuickBooks account per category. Chosen here, not by the model. */
const LEDGER_ACCOUNTS: Record<Category, string> = {
  office_furniture: "Office Furniture and Equipment",
  it_equipment: "Computer Equipment",
  general_supplies: "Office and General Supplies",
  baking_ingredients: "Cost of Goods Sold: Ingredients",
  packaging: "Packaging Supplies",
  services: "Contract Services",
  other: "Uncategorized Expense"
};

export function createProviderTransport(options: ProviderTransportOptions): JevTransport {
  return async (request: DecisionRequest, signal: AbortSignal) => {
    if (request.kind !== "J1") throw new Error(`decision service: ${request.kind} is not connected`);
    const body = JSON.stringify({ model: PROVIDER_MODEL, ...j1Body(request.input) });
    const reserved = (new TextEncoder().encode(body).length + OVERHEAD_TOKENS) * NANOS_PER_INPUT_TOKEN;
    if (!(await options.spend.reserve(reserved))) throw new Error("decision service: spending cap reached");
    // The deadline may have passed while reserving: don't start a call nobody is waiting for.
    if (signal.aborted) throw new Error("decision service: out of time");

    const response = await options.fetch(PROVIDER_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body,
      redirect: "manual",
      signal
    });
    if (response.status !== 200) throw new Error(`decision service: HTTP ${response.status}`);
    const reply = (await response.json()) as { model?: unknown; answers?: Record<string, unknown>; usage?: { input_tokens?: unknown } } | null;

    const tokens = reply?.usage?.input_tokens;
    // Unreported usage keeps the reservation. So does a failed write: it only leaves the count high.
    if (Number.isSafeInteger(tokens) && (tokens as number) > 0) await options.spend.settle(reserved, (tokens as number) * NANOS_PER_INPUT_TOKEN).catch(() => undefined);
    if (reply?.model !== PROVIDER_MODEL) throw new Error("decision service: answered by another model");
    return category(reply.answers?.category);
  };
}

/** The chosen category and its probability. Anything unexpected is left for interpret() to refuse. */
function category(answer: unknown): JevRawAnswer {
  const { choice, probabilities } = (answer ?? {}) as { choice?: unknown; probabilities?: Record<string, unknown> };
  if (typeof choice !== "string" || !Object.hasOwn(LEDGER_ACCOUNTS, choice)) throw new Error("decision service: unusable answer");
  return { label: "categorized", confidence: probabilities?.[choice] as number, category: choice, ledger_account: LEDGER_ACCOUNTS[choice as Category] };
}
