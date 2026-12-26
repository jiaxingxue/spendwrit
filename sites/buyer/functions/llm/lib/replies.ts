// No-cost replies of /llm/default (contracts llm/default-endpoint.md): the quota-out reply and
// the guided demo's scripted fallback. Both are ordinary OpenAI chat-completions answers with
// HTTP 200, streamed (SSE) or not, and never carry an `error` member. No model runs for them.
import { QUOTA_OUT_TEXT } from "../../../../../packages/contracts/src/llm";

export { QUOTA_OUT_TEXT };

/** The model name the no-cost replies carry (the golden fixture's). */
export const NO_COST_MODEL = "spendwrit-default";

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };

const NO_STORE = { "cache-control": "no-store" };

/** A 200 chat-completions reply carrying `message`, as JSON or as SSE chunks ending in [DONE]. */
export function assistantReply(message: AssistantMessage, stream: boolean, now = Date.now()): Response {
  const created = Math.floor(now / 1000);
  const id = message.tool_calls?.length ? "chatcmpl-spendwrit-scripted" : message.content === QUOTA_OUT_TEXT ? "chatcmpl-spendwrit-quota-out" : "chatcmpl-spendwrit-scripted";
  const finish = message.tool_calls?.length ? "tool_calls" : "stop";
  if (!stream) {
    const body = {
      id, object: "chat.completion", created, model: NO_COST_MODEL,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...NO_STORE } });
  }
  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: NO_COST_MODEL, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  let sse = chunk({ role: "assistant", content: "" }, null);
  if (message.tool_calls?.length) sse += chunk({ tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) }, null);
  else sse += chunk({ content: message.content ?? "" }, null);
  sse += chunk({}, finish) + "data: [DONE]\n\n";
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...NO_STORE } });
}

/** The quota-out reply: exactly QUOTA_OUT_TEXT, finish_reason "stop", no tool calls. */
export const quotaOutReply = (stream: boolean, now?: number): Response => assistantReply({ role: "assistant", content: QUOTA_OUT_TEXT }, stream, now);

/** A short plain-text refusal for a request that is not a chat request at all (never for a spent budget). */
export function plainError(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE } });
}
