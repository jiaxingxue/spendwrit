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
import { j2Body } from "../prompts/j2.js";
import { j3Body } from "../prompts/j3.js";
import { j5Body } from "../prompts/j5.js";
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
export const LEDGER_ACCOUNTS: Record<Category, string> = {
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
    const body = JSON.stringify({ model: PROVIDER_MODEL, ...question(request) });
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
    return read(request, reply.answers ?? {});
  };
}

function question(request: DecisionRequest): { state: unknown; questions: Record<string, unknown> } {
  switch (request.kind) {
    case "J1":
      return j1Body(request.input);
    case "J2":
      return j2Body(request.input);
    case "J3":
      return j3Body(request.input);
    case "J5":
      return j5Body(request.input);
    default:
      throw new Error(`decision service: ${request.kind} is not connected`);
  }
}

/** The answers as interpret() takes them. It refuses an unknown label or a bad probability. */
function read(request: DecisionRequest, answers: Record<string, unknown>): JevRawAnswer {
  if (request.kind === "J1") {
    const { choice, probability } = chosen(answers.category);
    if (!Object.hasOwn(LEDGER_ACCOUNTS, choice)) throw new Error("decision service: unusable answer");
    return { label: "categorized", confidence: probability, category: choice, ledger_account: LEDGER_ACCOUNTS[choice as Category] };
  }
  if (request.kind === "J3" || request.kind === "J5") {
    const { choice, probability } = chosen(request.kind === "J3" ? answers.item : answers.note);
    return { label: choice, confidence: probability };
  }
  // J2: a split if any earlier purchase is for the same need, as sure as the surest link. Not a split
  // only if none is, as sure as the least sure of them.
  const each = (request.kind === "J2" ? request.input.recent : []).map((r, i) => ({ id: r.request_id, ...chosen(answers[`p${i + 1}`]) }));
  if (each.length === 0 || each.some((a) => a.choice !== "same_need" && a.choice !== "different_need")) throw new Error("decision service: unusable answer");
  const same = each.filter((a) => a.choice === "same_need");
  return same.length > 0
    ? { label: "split_intent", confidence: Math.max(...same.map((a) => a.probability)), linked_request_ids: same.map((a) => a.id) }
    : { label: "no_split_intent", confidence: Math.min(...each.map((a) => a.probability)) };
}

function chosen(answer: unknown): { choice: string; probability: number } {
  const { choice, probabilities } = (answer ?? {}) as { choice?: unknown; probabilities?: Record<string, unknown> };
  const probability = typeof choice === "string" ? probabilities?.[choice] : undefined;
  if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) throw new Error("decision service: unusable answer");
  return { choice: choice as string, probability };
}
