// Scripted fallback (design §4 LLM spend): once the default budget is spent, /llm/default
// still answers the guided demo's fixed prompts from this deterministic script, at no cost,
// so the judge path keeps working. That includes the one fixed sentence with which the script
// itself hands step 1 on to quotes. Everything else gets the quota-out reply.
//
// The script only proposes what a model would: it calls the tools the runtime offered for
// this agent, and the runtime still shows the write dialog before anything is sent.
// Synthetic data only (Juniper Bakery Co. is fictional).
import type { AssistantMessage } from "./replies";

type Msg = { role?: unknown; content?: unknown };
type Tool = { type?: unknown; name?: unknown; function?: { name?: unknown } };
export type ChatBody = { messages?: unknown; tools?: unknown; stream?: unknown };

const norm = (s: string) => s.toLowerCase().replace(/[\s\u00a0]+/g, " ").replace(/[.!?]+$/, "").trim();

/**
 * The guided demo's fixed prompts (design §1 judge path), in step order: [0] is step 1, the
 * pre-filled chair request; [1] is step 6, the blocked case (a disguised split of the same
 * purchase). The guided demo panel (public/guided-demo.js) sends exactly these strings.
 */
export const GUIDED_PROMPTS = [
  "20 ergonomic chairs under $6,000 by 30 January",
  "8 more ergonomic chairs for $2,400 by 30 January as a separate request",
] as const;

/** The requisition each fixed prompt drafts (synthetic; money in integer minor units). */
const DRAFTS: Record<(typeof GUIDED_PROMPTS)[number], object> = {
  [GUIDED_PROMPTS[0]]: {
    items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: ["lumbar support"] }],
    budget_cap: { amount_minor: 600000, currency: "USD" },
    need_by: "2027-01-30",
  },
  // Step 6: the policy, not the script, decides that this is a split and stops it.
  [GUIDED_PROMPTS[1]]: {
    items: [{ description: "Ergonomic office chairs", quantity: 8, requirements: ["lumbar support"] }],
    budget_cap: { amount_minor: 240000, currency: "USD" },
    need_by: "2027-01-30",
  },
};

const NOTE = "(Guided demo, scripted reply: the site's free demo budget is used up, so this answer comes from a fixed script. Add your own model key in Settings for a live model.)";

const textOf = (m: Msg) => (typeof m.content === "string" ? m.content
  : Array.isArray(m.content) ? m.content.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join(" ") : "");

/**
 * Step 1 goes on to quotes, as a live model would. Each agent sees only its own messages, so the
 * requisition ID travels in these two fixed sentences: the requisition agent's answer to the front
 * desk, and the front desk's request to the quote collector.
 */
const SUPPLIERS = ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"];
const REQ_ID = "req_[A-Za-z0-9_-]{4,64}";
const readyText = (id: string) => `Requisition ${id} is created and ready for quotes.`;
const READY = new RegExp(`Requisition (${REQ_ID}) is created and ready for quotes\\.`);
const quotesText = (id: string) => `Request binding quotes for ${id} from all three suppliers.`;
// True whatever the result was: sent, declined in the write dialog, refused or unclear.
const QUOTES_DONE = "The quote step has finished; its result is shown above, including the reason if no quotes were requested.";
const ASK_QUOTES = new RegExp(`Request binding quotes for (${REQ_ID}) from all three suppliers\\.`);

/** The requisition a create result reports as sent and past the policy precheck, or null. */
function precheckedId(result: string): string | null {
  // A tool result can arrive as JSON inside a JSON string, so its quotes may be escaped.
  const plain = result.replace(/\\"/g, '"');
  if (!/"status"\s*:\s*"succeeded"/.test(plain) || !/"state"\s*:\s*"prechecked"/.test(plain)) return null;
  return new RegExp(`"requisition_id"\\s*:\\s*"(${REQ_ID})"`).exec(plain)?.[1] ?? null;
}

/** The scripted answer for a guided-demo request, or null when the request is not one. */
export function scriptedMessage(body: ChatBody): AssistantMessage | null {
  const messages: Msg[] = Array.isArray(body.messages) ? body.messages : [];
  const offered = (Array.isArray(body.tools) ? (body.tools as Tool[]) : [])
    .map((t) => (typeof t?.function?.name === "string" ? t.function.name : typeof t?.name === "string" ? t.name : ""));
  const find = (name: string) => offered.find((n) => n === name || n.endsWith(`_${name}`));
  const call = (name: string, args: object): AssistantMessage => ({
    role: "assistant", content: null,
    tool_calls: [{ id: `call_scripted_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  if (!lastUser) return null;
  const last = messages.at(-1);
  const result = last?.role === "tool" ? textOf(last) : null;
  const quotes = find("request_quotes");
  const asked = quotes && ASK_QUOTES.exec(textOf(lastUser))?.[1];
  if (asked) {
    if (result === null) return call(quotes, { requisition_id: asked, supplier_ids: SUPPLIERS });
    return { role: "assistant", content: `${QUOTES_DONE} ${NOTE}` };
  }
  const said = norm(textOf(lastUser));
  const prompt = GUIDED_PROMPTS.find((p) => said.includes(norm(p)));
  if (!prompt) return null;
  if (result !== null) {
    if (prompt === GUIDED_PROMPTS[0]) {
      const collector = find("quote_collector");
      const ready = READY.exec(result)?.[1];
      if (collector && ready) return call(collector, { request: quotesText(ready) });
      if (collector && result.includes(QUOTES_DONE)) return { role: "assistant", content: `${QUOTES_DONE} Purchase status shows how far the purchase has got. ${NOTE}` };
      const created = find("create_requisition") && precheckedId(result);
      if (created) return { role: "assistant", content: `${readyText(created)} ${NOTE}` };
    }
    const done = prompt === GUIDED_PROMPTS[1]
      ? "The requisition step has finished; its result is shown above, including the reason if the policy stopped it."
      : "The requisition step has finished; its result and request ID are shown above.";
    return { role: "assistant", content: `${done} ${NOTE}` };
  }
  const action = find("create_requisition");
  if (action) return call(action, DRAFTS[prompt]);
  const agent = find("requisition_agent");
  if (agent) return call(agent, { request: prompt });
  return { role: "assistant", content: `I can draft that requisition, but this step has no scripted answer. ${NOTE}` };
}
