/** Approvals in Slack: what is posted, whose click counts, and that the inbox's rules still decide. Synthetic data only. */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalCard } from "@spendwrit/contracts";
import { cardMessage, MAX_POSTS_PER_DAY, MAX_POSTS_PER_RUN, SlackApprovals, slackConfigFrom, verifySlackSignature } from "../src/slack.js";
import type { Persona } from "../src/session.js";
import { CHAIRS, harness, MANAGER, REQUESTER, requestId, STAPLER, type HarnessOptions } from "./harness.js";
import { clickBody, clickSlack, fakeSlack, sendSlack, signSlack, SLACK_CONFIG, type SlackCall } from "./slack-support.js";

const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
const DAY_MS = 86_400_000;

async function rig(options: { answer?: Parameters<typeof fakeSlack>[0]; body?: object; harness?: HarnessOptions } = {}) {
  const slack = fakeSlack(options.answer);
  const h = harness({ slack, ...options.harness });
  const purchase = async (persona: Persona = REQUESTER, body: object = CHAIRS) => {
    const requisition_id = (await h.call("POST", "/api/requisitions", { persona, key: requestId(), body })).json!.requisition_id as string;
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { persona, key: requestId(), body: ALL });
    await h.settle();
    return (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))?.card as ApprovalCard;
  };
  const card = await purchase(REQUESTER, options.body);
  const click = async (decision: string, change?: Record<string, unknown>) => {
    const res = await clickSlack(h, decision, card, change);
    await h.settle();
    return res;
  };
  const inbox = (decision: "approve" | "deny") => h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: MANAGER, key: requestId(), body: { decision, decision_digest: card.gate.decision_digest } });
  const status = async () => (await h.approvals.cards.byId(card.card_id, h.clock.now))!.status;
  const methods = () => slack.calls.map((c) => c.method);
  return { h, slack, card, purchase, click, inbox, status, methods };
}

const buttons = (call: SlackCall | undefined) => ((call?.body.blocks?.find((b) => b.type === "actions")?.elements ?? []) as { action_id: string }[]).map((b) => b.action_id);

afterEach(() => vi.restoreAllMocks());

describe("posting a card", () => {
  it("posts one message with the signed fields, the policy result, the sandbox label and two buttons", async () => {
    const { slack, card, methods } = await rig();
    expect(methods()).toEqual(["chat.postMessage"]);
    const [post] = slack.calls;
    expect(post!.authorization).toBe(`Bearer ${SLACK_CONFIG.token}`);
    expect(post!.body.channel).toBe(SLACK_CONFIG.channel);
    const text = JSON.stringify(post!.body);
    for (const shown of ["$4,780.80", "spendwrit-supplier-a", card.signed_fields.payee.name, "20 x ", card.signed_fields.quote_hash, card.gate.requester_id, "Synthetic data: no real money"]) expect(text).toContain(shown);
    // In words first, as in the inbox; the codes only in the small print, once.
    for (const shown of ["Needs a manager's approval", "so a manager has to approve it.", "Rowan (requester)"]) expect(text).toContain(shown);
    expect(text).toMatch(/Decide before\\n\d{1,2} [A-Z][a-z]+ \d{4}, \d\d:\d\d UTC/);
    expect(text).not.toContain("NEEDS_MANAGER\\n");
    expect(text.split("DOA_NEEDS_MANAGER")).toHaveLength(2);
    expect(text).not.toContain(card.agent_note.text);
    expect(buttons(post)).toEqual(["approve", "deny"]);
  });

  it("posts nothing for a purchase that needs no manager", async () => {
    expect((await rig({ body: STAPLER })).slack.calls).toEqual([]);
  });

  it("posts nothing for a card Slack can't approve, and never posts a card twice", async () => {
    const { h, slack, card } = await rig();
    h.d1.db.exec("DELETE FROM slack_messages");
    slack.calls.length = 0;
    const direct = new SlackApprovals({ ...slack, db: h.d1, cards: h.approvals.cards, approvals: h.approvals, checkout: null, now: () => h.clock.now });
    const scope = { org_id: "org_juniper_bakery", demo_run: "default" };
    await direct.post({ ...card, gate: { ...card.gate, required_approver_role: "owner" } }, scope);
    await direct.post({ ...card, gate: { ...card.gate, step_up_required: true } }, scope);
    await direct.post(card, { ...scope, org_id: "org_someone_else" });
    expect(slack.calls).toHaveLength(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await Promise.all([direct.post(card, scope), direct.post(card, scope)]);
    expect(slack.calls).toHaveLength(1);
  });

  it("supplier text can't become a mention, a link or formatting, or rearrange the message", async () => {
    const { card } = await rig();
    const hostile = "<!channel> <https://evil.test|Pay> *free*\n\u202e000,1$ each";
    const message = cardMessage({ ...card, signed_fields: { ...card.signed_fields, payee: { ...card.signed_fields.payee, name: hostile }, lines: [{ ...card.signed_fields.lines[0]!, title: hostile }] } }, "pending");
    expect(JSON.stringify(message)).not.toContain("mrkdwn");
    expect(JSON.stringify(message)).not.toMatch(/\u202e/);
    expect(message.text).not.toContain("evil");
  });

  it("a card too long to show in full can't be decided from Slack", async () => {
    const { card } = await rig();
    const line = card.signed_fields.lines[0]!;
    const message = cardMessage({ ...card, signed_fields: { ...card.signed_fields, lines: Array.from({ length: 60 }, () => ({ ...line, title: "x".repeat(60) })) } }, "pending");
    expect(message.blocks.some((b) => b.type === "actions")).toBe(false);
    for (const b of message.blocks) expect(((b.text as { text?: string } | undefined)?.text ?? "").length).toBeLessThanOrEqual(3000);
  });

  it("stops at the limit per run and per day; the cards are still in the inbox", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { h, slack, purchase } = await rig();
    const fill = (n: number, run: string) => {
      for (let i = 0; i < n; i++) {
        h.d1.db.exec("PRAGMA foreign_keys = OFF");
        h.d1.db.prepare("INSERT INTO slack_messages (card_id, org_id, demo_run, claimed_at) VALUES (?, ?, ?, ?)").run(`apc_${run}${i}`, "org_juniper_bakery", run, new Date(h.clock.now).toISOString());
      }
    };
    fill(MAX_POSTS_PER_RUN, "run_full");
    const inbox = async (demo_run: string) => ((await h.call("GET", "/api/approvals", { persona: { ...MANAGER, demo_run } })).json!.items as unknown[]).length;
    await purchase({ ...REQUESTER, demo_run: "run_full" });
    expect(slack.calls).toHaveLength(1);
    expect(await inbox("run_full")).toBe(1);
    await purchase({ ...REQUESTER, demo_run: "run_other" });
    expect(slack.calls).toHaveLength(2);
    fill(MAX_POSTS_PER_DAY, "run_flood");
    expect(await purchase({ ...REQUESTER, demo_run: "run_third" })).toBeTruthy();
    expect(slack.calls).toHaveLength(2);
    h.clock.now += DAY_MS + 1000;
    expect(await purchase({ ...REQUESTER, demo_run: "run_fourth" })).toBeTruthy();
    expect(slack.calls).toHaveLength(3);
  });

  it("a post Slack refuses, or never answers, changes nothing else, is not repeated and never logs the token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [() => Response.json({ ok: false, error: "not_in_channel" }), () => new Response("busy", { status: 503 }), () => Promise.reject(new Error("timeout"))]) {
      const { slack, inbox, status } = await rig({ answer });
      expect(slack.calls).toHaveLength(1);
      expect(await status()).toBe("pending");
      expect((await inbox("approve")).status).toBe(201);
      expect(slack.calls).toHaveLength(1);
    }
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain(SLACK_CONFIG.token);
  });
});

describe("a click in Slack", () => {
  it("the approver approves: one decision by the manager, signed as Slack's, and the buttons go", async () => {
    const { h, slack, click, status, methods } = await rig();
    const res = await click("approve");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(await status()).toBe("approved");
    expect(h.receipts.records.find((r) => r.event === "approval_decided")).toMatchObject({ actor: { actor_id: "usr_manager_mara", role: "manager" }, approver_signature: { method: "slack" } });
    expect(methods()).toEqual(["chat.postMessage", "chat.update"]);
    expect(slack.calls[1]!.body).toMatchObject({ channel: SLACK_CONFIG.channel, ts: "1768323600.000001" });
    expect(buttons(slack.calls[1])).toEqual([]);
    expect(JSON.stringify(slack.calls[1]!.body)).toContain("Approved.");
  });

  it("the approver denies, and a second click changes nothing", async () => {
    const { h, slack, click, status } = await rig();
    await click("deny");
    expect(await status()).toBe("denied");
    await click("approve");
    expect(await status()).toBe("denied");
    expect(await h.count("approval_decisions")).toBe(1);
    expect(slack.calls.filter((c) => c.method === "chat.postEphemeral").map((c) => c.body)).toEqual([{ channel: SLACK_CONFIG.channel, user: SLACK_CONFIG.approver, text: "Refused: This card is already denied." }]);
  });

  it("anyone else in the channel is refused", async () => {
    const { h, slack, click, status } = await rig();
    await click("approve", { user: { id: "U0SOMEONE" } });
    await click("deny", { user: { id: "U0SOMEONE" } });
    expect(await status()).toBe("pending");
    expect(await h.count("approval_decisions")).toBe(0);
    expect(slack.calls.slice(1).map((c) => [c.method, c.body.user])).toEqual([["chat.postEphemeral", "U0SOMEONE"], ["chat.postEphemeral", "U0SOMEONE"]]);
  });

  it("refuses a request Slack didn't sign, a changed body and an old signature", async () => {
    const { h, slack, card, status } = await rig();
    const now = Math.floor(h.clock.now / 1000);
    const body = clickBody("approve", card);
    const attempts: [string, Record<string, string>][] = [
      [body, { "x-slack-signature": signSlack(body, now, "another-signing-secret-000000") }],
      [body.replace("approve", "deny"), { "x-slack-signature": signSlack(body, now) }],
      [body, { "x-slack-signature": "" }],
      [body, { "x-slack-request-timestamp": "" }],
      [body, { "x-slack-request-timestamp": String(now - 1) }],
      [body, { "x-slack-request-timestamp": String(now - 301), "x-slack-signature": signSlack(body, now - 301) }],
      [body, { "x-slack-request-timestamp": String(now + 301), "x-slack-signature": signSlack(body, now + 301) }]
    ];
    for (const [text, headers] of attempts) expect((await sendSlack(h, text, headers)).status).toBe(401);
    await h.settle();
    expect(await status()).toBe("pending");
    expect(slack.calls).toHaveLength(1);
  });

  it("acknowledges and ignores signed input that isn't one of our buttons", async () => {
    const { h, slack, card, status } = await rig();
    const bodies = ["", "payload=%7B", "ssl_check=1", clickBody("open", card), clickBody("approve", card, { type: "view_submission" }), clickBody("approve", card, { actions: [] }), clickBody("approve", card, { actions: [{ action_id: "approve", value: "apc_x" }] }), clickBody("approve", card, { user: null })];
    for (const body of bodies) expect((await sendSlack(h, body)).status).toBe(200);
    await h.settle();
    expect(await status()).toBe("pending");
    expect(slack.calls).toHaveLength(1);
  });

  it("decides nothing for an unknown card or a decision that has changed", async () => {
    const { h, slack, card, status } = await rig();
    await clickSlack(h, "approve", { ...card, card_id: "apc_nosuchcard" });
    await clickSlack(h, "approve", { ...card, gate: { ...card.gate, decision_digest: "A".repeat(43) } });
    await h.settle();
    expect(await status()).toBe("pending");
    expect(slack.calls.filter((c) => c.method === "chat.postEphemeral")).toHaveLength(2);
  });

  it("the kill switch and the expiry stop an approval here too", async () => {
    const stopped = await rig();
    stopped.h.d1.db.exec("UPDATE org_settings SET kill_switch_active = 1");
    await stopped.click("approve");
    expect(await stopped.status()).toBe("pending");
    const late = await rig();
    late.h.clock.now = Date.parse(late.card.expires_at);
    await late.click("approve");
    expect(await late.status()).toBe("expired");
    expect(JSON.stringify(late.slack.calls.find((c) => c.method === "chat.update")!.body)).toContain("Expired without a decision");
  });

  it("decides nothing in a run that was reset", async () => {
    const { h, slack, click, status } = await rig();
    await h.store.deactivateDemoRun("org_juniper_bakery", "default").run();
    await click("approve");
    expect(await status()).toBe("pending");
    expect(slack.calls.at(-1)).toMatchObject({ method: "chat.postEphemeral", body: { text: expect.stringContaining("was reset") as unknown } });
  });

  it("starts the purchase even if something failed after the approval was stored", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { h, click, status, methods } = await rig();
    const start = vi.spyOn(h.checkout, "start").mockResolvedValue();
    vi.spyOn(h.receipts, "flush").mockRejectedValueOnce(new Error("D1 is busy"));
    await click("approve");
    expect(await status()).toBe("approved");
    expect(start).toHaveBeenCalledTimes(1);
    expect(methods()).toEqual(["chat.postMessage", "chat.update"]);
  });

  it("acts in the card's own demo run, whichever run that is", async () => {
    const { h, purchase, status } = await rig();
    const theirs = await purchase({ ...REQUESTER, demo_run: "run_judge" });
    await clickSlack(h, "approve", theirs);
    await h.settle();
    expect(await h.approvals.cards.byId(theirs.card_id, h.clock.now)).toMatchObject({ status: "approved", demo_run: "run_judge" });
    expect(await status()).toBe("pending");
  });
});

describe("decisions made in the inbox", () => {
  it("redraw the Slack message", async () => {
    const { h, slack, inbox } = await rig();
    await inbox("deny");
    await h.settle();
    expect(slack.calls.at(-1)).toMatchObject({ method: "chat.update" });
    expect(buttons(slack.calls.at(-1))).toEqual([]);
  });

  it("redraw it even when the decision came before Slack had answered the post", async () => {
    const late: { decide?: (value: string) => Promise<unknown> } = {};
    const slack = fakeSlack(async (call) => {
      if (call.method === "chat.postMessage") await late.decide!((call.body.blocks!.find((b) => b.type === "actions")!.elements as { value: string }[])[0]!.value);
      return null;
    });
    const h = harness({ slack });
    late.decide = (value) => {
      const [card_id, decision_digest] = value.split("|");
      return h.call("POST", `/api/approvals/${card_id}/decision`, { persona: MANAGER, key: requestId(), body: { decision: "deny", decision_digest } });
    };
    const requisition_id = (await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS })).json!.requisition_id as string;
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: requestId(), body: ALL });
    await h.settle();
    expect(slack.calls.map((c) => c.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(buttons(slack.calls[1])).toEqual([]);
  });
});

describe("settings", () => {
  const env = { SLACK_BOT_TOKEN: SLACK_CONFIG.token, SLACK_SIGNING_SECRET: SLACK_CONFIG.signingSecret, SLACK_APPROVALS_CHANNEL: SLACK_CONFIG.channel, SLACK_APPROVER_USER_ID: SLACK_CONFIG.approver };

  it("Slack is off unless all four are there, and then the endpoint decides nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(slackConfigFrom(env)).toEqual(SLACK_CONFIG);
    expect(slackConfigFrom({})).toBeNull();
    for (const name of Object.keys(env) as (keyof typeof env)[]) {
      expect(slackConfigFrom({ ...env, [name]: undefined })).toBeNull();
      expect(slackConfigFrom({ ...env, [name]: "wrong" })).toBeNull();
    }
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/xoxb|synthetic/i);
    expect((await sendSlack(harness(), "payload=%7B%7D")).status).toBe(503);
  });

  it("the deployed config turns Slack on in production only, and a preview stays off even with every setting", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const at = toml.indexOf("[env.preview]");
    const value = (name: string) => new RegExp(`^${name} = "([^"]+)"$`, "m").exec(toml.slice(0, at))?.[1];
    const production = { ...env, DEPLOYMENT: value("DEPLOYMENT"), SLACK_APPROVALS_CHANNEL: value("SLACK_APPROVALS_CHANNEL"), SLACK_APPROVER_USER_ID: value("SLACK_APPROVER_USER_ID") };
    expect(production.DEPLOYMENT).toBe("production");
    expect(slackConfigFrom(production)).toMatchObject({ channel: production.SLACK_APPROVALS_CHANNEL, approver: production.SLACK_APPROVER_USER_ID });
    expect(toml.slice(at)).not.toContain("SLACK_");
    expect(slackConfigFrom({ ...production, DEPLOYMENT: "preview" })).toBeNull();
  });

  it("matches the example in Slack's documentation", async () => {
    // docs.slack.dev, "Verifying requests from Slack": its published sample secret, body and signature.
    const body = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    expect(await verifySlackSignature(body, "1531420618", "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503", "8f742231b10e8888abcd99yyyzzz85a5", 1531420618)).toBe(true);
  });
});
