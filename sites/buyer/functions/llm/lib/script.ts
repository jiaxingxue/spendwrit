// Scripted fallback (design §4 LLM spend): once the default budget is spent, /llm/default
// still answers the guided demo's fixed prompts from this deterministic script, at no cost,
// so the judge path keeps working. Everything else gets the quota-out reply.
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
  "8 more ergonomic chairs for $2,400 as a separate request",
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

/** The scripted answer for a guided-demo request, or null when the request is not one. */
export function scriptedMessage(body: ChatBody): AssistantMessage | null {
  const messages: Msg[] = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  if (!lastUser) return null;
  const said = norm(textOf(lastUser));
  const prompt = GUIDED_PROMPTS.find((p) => said.includes(norm(p)));
  if (!prompt) return null;
  if (messages.at(-1)?.role === "tool") {
    const done = prompt === GUIDED_PROMPTS[1]
      ? "The requisition step has finished; its result is shown above, including the reason if the policy stopped it."
      : "The requisition step has finished; its result and request ID are shown above.";
    return { role: "assistant", content: `${done} ${NOTE}` };
  }
  const offered = (Array.isArray(body.tools) ? (body.tools as Tool[]) : [])
    .map((t) => (typeof t?.function?.name === "string" ? t.function.name : typeof t?.name === "string" ? t.name : ""));
  const call = (name: string, args: object): AssistantMessage => ({
    role: "assistant", content: null,
    tool_calls: [{ id: `call_scripted_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });
  const action = offered.find((n) => /(^|_)create_requisition$/.test(n));
  if (action) return call(action, DRAFTS[prompt]);
  const agent = offered.find((n) => /(^|_)requisition_agent$/.test(n));
  if (agent) return call(agent, { request: prompt });
  return { role: "assistant", content: `I can draft that requisition, but this step has no scripted answer. ${NOTE}` };
}
