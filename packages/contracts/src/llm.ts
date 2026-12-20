/** The exact text /llm/default answers with once the default-model budget is spent. */
export const QUOTA_OUT_TEXT = "The site's free demo budget is used up. Add your own model key in Settings to keep going." as const;

/** Request header that makes /llm/default answer with the quota-out reply (test hook; llm/default-endpoint.md). */
export const SIMULATE_HEADER = "X-SpendWrit-Simulate" as const;
export const SIMULATE_BUDGET_SPENT = "budget-spent" as const;

/** schemas/llm-quota-out-reply.json — OpenAI chat-completions shape, HTTP 200, no error member, no cost. */
export interface LlmQuotaOutReply {
  id: `chatcmpl-${string}`;
  object: "chat.completion";
  created: number;
  model: string;
  choices: [
    {
      index: 0;
      message: { role: "assistant"; content: typeof QUOTA_OUT_TEXT; refusal?: null };
      finish_reason: "stop";
      logprobs?: null;
    }
  ];
  usage?: { prompt_tokens: 0; completion_tokens: 0; total_tokens: 0 };
}
