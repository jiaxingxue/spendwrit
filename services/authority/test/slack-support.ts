/** A stand-in for Slack: records Web API calls, and signs clicks the way Slack does. Nothing leaves the process. */
import { createHmac } from "node:crypto";
import type { ApprovalCard } from "@spendwrit/contracts";
import { SLACK_PATH, type SlackConfig } from "../src/slack.js";
import type { harness } from "./harness.js";

export const SLACK_CONFIG: SlackConfig = { token: "xoxb-SYNTHETIC-not-a-token", signingSecret: "synthetic-slack-signing-secret", channel: "C0SYNTHETIC", approver: "U0CHRISTEST" };

export interface SlackCall { method: string; authorization: string; body: Record<string, unknown> & { text?: string; blocks?: Record<string, unknown>[] } }

/** `answer` can replace Slack's reply to a call. */
export function fakeSlack(answer: (call: SlackCall) => Response | null | Promise<Response | null> = () => null) {
  const calls: SlackCall[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const call = { method: url.replace("https://slack.com/api/", ""), authorization: (init.headers as Record<string, string>).authorization!, body: JSON.parse(init.body as string) as SlackCall["body"] };
    calls.push(call);
    return (await answer(call)) ?? Response.json({ ok: true, channel: SLACK_CONFIG.channel, ts: `1768323600.00000${calls.length}` });
  };
  return { config: SLACK_CONFIG, fetch, calls };
}

export const signSlack = (body: string, timestamp: number, secret = SLACK_CONFIG.signingSecret) => `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

export function clickBody(decision: string, card: Pick<ApprovalCard, "card_id" | "gate">, change: Record<string, unknown> = {}): string {
  const payload = { type: "block_actions", user: { id: SLACK_CONFIG.approver }, channel: { id: SLACK_CONFIG.channel }, actions: [{ type: "button", action_id: decision, value: `${card.card_id}|${card.gate.decision_digest}` }], ...change };
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

export function sendSlack(h: ReturnType<typeof harness>, body: string, headers: Record<string, string> = {}): Promise<Response> {
  const timestamp = Math.floor(h.clock.now / 1000);
  const all = { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": String(timestamp), "x-slack-signature": signSlack(body, timestamp), ...headers };
  return h.app.fetch(new Request(`https://spendwrit-buyer.pages.dev${SLACK_PATH}`, { method: "POST", headers: all, body }), h.schedule);
}

export const clickSlack = (h: ReturnType<typeof harness>, decision: string, card: Pick<ApprovalCard, "card_id" | "gate">, change?: Record<string, unknown>) => sendSlack(h, clickBody(decision, card, change));
