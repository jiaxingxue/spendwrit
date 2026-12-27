/**
 * Approvals in Slack (sandbox workspace only). A card that needs a manager is posted to one private
 * channel, and one named Slack user may approve or deny it there.
 *
 *   - The buttons call the same Approvals.decide as the inbox, as the manager persona of the card's
 *     own demo run. Every rule, the separation of duties and the one decision per card hold there.
 *   - A click counts only if Slack signed it (X-Slack-Signature, within five minutes) and the
 *     configured approver made it. The button carries the card and the decision digest it showed.
 *   - The message shows the fields the supplier signed and the policy result. Supplier text goes out
 *     as plain text, so it can't become a link, a mention or formatting. The agent's note is left
 *     out: Slack can't collapse it.
 *   - Slack needs an answer within three seconds, so a click is acknowledged first and decided after.
 *     The message is then redrawn from the stored card, whichever way it was decided.
 *   - Posting is limited, so a script that makes purchases can't flood the channel. A card that isn't
 *     posted is still in the inbox. A failed or unclear post is never repeated.
 *
 * Off unless all four settings are present. Previews never have them.
 */
import type { ApprovalCard, Money } from "@spendwrit/contracts";
import type { ApprovalStore, Approvals, StoredCard } from "./approvals.js";
import type { Checkout } from "./checkout.js";
import type { D1DatabaseLike } from "./d1.js";
import { ProblemError } from "./http.js";
import { DEMO_ORG, DEMO_PERSONAS } from "./persona-switch.js";
import type { ReceiptScope } from "./receipts.js";
// @ts-expect-error: plain JavaScript without types. The buyer's page and this card say the same in the same words.
import * as words from "../../../sites/buyer/public/reasons.js";

export const SLACK_PATH = "/api/slack/interactions";
/** Messages in any 24 hours, over every demo run, and in one run. */
export const MAX_POSTS_PER_DAY = 100;
export const MAX_POSTS_PER_RUN = 10;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 256 * 1024;
const SLACK_TIMEOUT_MS = 5000;
/** Slack's limit for one text block is 3000 characters. */
const MAX_LINES_TEXT = 2900;

export interface SlackEnv {
  DEPLOYMENT?: string;
  /** Worker secrets, production only. */
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  /** wrangler [vars]: the private channel's ID, and the one Slack user who may decide. */
  SLACK_APPROVALS_CHANNEL?: string;
  SLACK_APPROVER_USER_ID?: string;
}

export interface SlackConfig {
  token: string;
  signingSecret: string;
  channel: string;
  approver: string;
}

let warned = false;

/** The settings, or null (Slack is off) unless all four are present and well formed. Always null on a preview. */
export function slackConfigFrom(env: SlackEnv): SlackConfig | null {
  if (env.DEPLOYMENT === "preview") return null;
  const checks: [keyof SlackEnv, RegExp][] = [["SLACK_BOT_TOKEN", /^xoxb-\S+$/], ["SLACK_SIGNING_SECRET", /^\S{16,}$/], ["SLACK_APPROVALS_CHANNEL", /^[CG][A-Z0-9]{6,}$/], ["SLACK_APPROVER_USER_ID", /^[UW][A-Z0-9]{6,}$/]];
  const bad = checks.filter(([name, pattern]) => !pattern.test(env[name] ?? "")).map(([name]) => name);
  if (bad.length === 0) return { token: env.SLACK_BOT_TOKEN!, signingSecret: env.SLACK_SIGNING_SECRET!, channel: env.SLACK_APPROVALS_CHANNEL!, approver: env.SLACK_APPROVER_USER_ID! };
  if (bad.length < checks.length && !warned) {
    warned = true;
    console.error("slack: off; missing or malformed:", bad.join(", "));
  }
  return null;
}

/** Slack's request signature: v0=HMAC-SHA256(signing secret, "v0:<timestamp>:<raw body>"), in hex. */
export async function verifySlackSignature(rawBody: string, timestamp: string | null, signature: string | null, secret: string, nowSeconds: number): Promise<boolean> {
  if (!timestamp || !/^[0-9]{1,12}$/.test(timestamp) || !signature || !/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(signature.slice(3).match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, mac, bytes.encode(`v0:${timestamp}:${rawBody}`)); // constant time
}

type Block = Record<string, unknown>;

const { explain, outcomeText, personText } = words as {
  explain: (codes: string[]) => { why: string[]; passed: string[] };
  outcomeText: (outcome: string) => string;
  personText: (actor_id: string) => string;
};

/** The reasons as the inbox gives them: why first, then what was found in order. */
function reasons(codes: string[]): string {
  const { why, passed } = explain(codes);
  return [...why.map((w) => `• ${w}`), ...(passed.length ? [`Also checked: ${passed.join(" ")}`] : [])].join("\n") || "No reason was recorded.";
}

/** "30 January 2027, 17:00 UTC": Slack shows one text to everyone, so the time zone is named. */
function when(timestamp: string): string {
  const at = new Date(timestamp);
  return `${at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}, ${at.toISOString().slice(11, 16)} UTC`;
}

function amount(m: Money): string {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: m.currency });
  return format.format(m.amount_minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

/** Text a supplier wrote, on one line, without the control and direction marks that could rearrange what is around it. */
const theirs = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
const plain = (text: string) => ({ type: "plain_text", text, emoji: false });
const field = (name: string, value: string) => plain(`${name}\n${value}`);
const CLOSED: Record<Exclude<ApprovalCard["status"], "pending">, string> = {
  approved: "Approved. The authority now does the checkout.",
  denied: "Denied. Nothing will be bought.",
  expired: "Expired without a decision. Nothing will be bought."
};

/** The message for a card: the inbox's facts, then the buttons or how it ended. */
export function cardMessage(card: StoredCard, status: ApprovalCard["status"]): { text: string; blocks: Block[] } {
  const { signed_fields: s, gate: g } = card;
  const total = amount(s.amount);
  const lines = s.lines.map((l) => `${l.quantity} x ${theirs(l.title)} (${l.sku}), ${amount(l.unit_amount)} each`).join("\n");
  const complete = lines.length <= MAX_LINES_TEXT;
  const value = `${card.card_id}|${g.decision_digest}`;
  const button = (decision: "approve" | "deny", label: string, style: string, question: string) => ({
    type: "button",
    action_id: decision,
    text: plain(label),
    style,
    value,
    confirm: { title: plain(`${label} this purchase?`), text: plain(question), confirm: plain(label), deny: plain("Go back"), style }
  });
  const end: Block =
    status !== "pending"
      ? { type: "section", text: plain(CLOSED[status]) }
      : complete
        ? {
            type: "actions",
            elements: [
              button("approve", "Approve", "primary", `Approving lets the authority pay ${s.payee.merchant_id} exactly ${total}, once.`),
              button("deny", "Deny", "danger", "Denying ends this purchase.")
            ]
          }
        : { type: "section", text: plain("This purchase has too many lines to show here in full. Decide it in the approver inbox.") };
  return {
    // The notification text: nothing a supplier wrote.
    text: `${status === "pending" ? "Approval needed" : `Purchase ${status}`}: ${total} to ${s.payee.merchant_id} (sandbox, synthetic)`,
    blocks: [
      { type: "header", text: plain(status === "pending" ? "Purchase waiting for approval" : `Purchase ${status}`) },
      { type: "context", elements: [plain("SpendWrit sandbox. Synthetic data: no real money, goods or suppliers.")] },
      { type: "section", text: plain(`${total} to ${theirs(s.payee.name)}`.slice(0, 3000)) },
      { type: "section", text: plain(complete ? lines : `${lines.slice(0, MAX_LINES_TEXT)}…`) },
      {
        type: "section",
        fields: [
          field("Payee ID", `${s.payee.merchant_id}\n${s.payee.origin}`),
          field("Policy result", outcomeText(g.outcome)),
          field("Requested by", personText(g.requester_id)),
          field("Decide before", when(card.expires_at))
        ]
      },
      { type: "section", text: plain(`Why\n${reasons(g.reason_codes)}`.slice(0, 3000)) },
      // The inbox's "Details". Slack can't collapse text, so these are small, at the end of the facts.
      {
        type: "context",
        elements: [
          plain("Details"),
          plain(`Requester ID: ${g.requester_id}`),
          plain(`Quote hash: ${s.quote_hash}`),
          plain(`Signing key: ${theirs(s.signer_kid)}`.slice(0, 1900)),
          plain(`Reason codes: ${g.reason_codes.join(", ")}`.slice(0, 1900))
        ]
      },
      { type: "context", elements: [plain("Everything above comes from the supplier's signed quote and the policy result. The agent's note isn't shown: it isn't verified and decides nothing.")] },
      end
    ]
  };
}

interface Click {
  user: string;
  decision: "approve" | "deny";
  card_id: string;
  decision_digest: string;
}

/** The click in a signed form body, or null if it is some other interaction. */
function clickFrom(rawBody: string): Click | null {
  try {
    const p = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "") as { type?: unknown; user?: { id?: unknown }; actions?: { action_id?: unknown; value?: unknown }[] };
    const action = p.actions?.[0];
    if (p.type !== "block_actions" || p.actions?.length !== 1 || (action?.action_id !== "approve" && action?.action_id !== "deny")) return null;
    if (typeof p.user?.id !== "string" || typeof action.value !== "string") return null;
    const [card_id, decision_digest, ...rest] = action.value.split("|");
    return card_id && decision_digest && rest.length === 0 ? { user: p.user.id, decision: action.action_id, card_id, decision_digest } : null;
  } catch {
    return null;
  }
}

export interface SlackDeps {
  config: SlackConfig;
  db: D1DatabaseLike;
  cards: ApprovalStore;
  approvals: Pick<Approvals, "decide">;
  checkout: Pick<Checkout, "start"> | null;
  now: () => number;
  /** Slack's Web API. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export class SlackApprovals {
  constructor(private readonly deps: SlackDeps) {}

  /** Post a new card, once, if a manager can approve it here. Never throws: the inbox has the card anyway. */
  async post(card: StoredCard, scope: ReceiptScope): Promise<void> {
    if (card.gate.required_approver_role !== "manager" || card.gate.step_up_required || scope.org_id !== DEMO_ORG) return;
    try {
      const now = this.deps.now();
      const claimed = await this.deps.db
        .prepare(
          `INSERT INTO slack_messages (card_id, org_id, demo_run, claimed_at) SELECT ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM slack_messages WHERE claimed_at > ?) < ${MAX_POSTS_PER_DAY}
             AND (SELECT COUNT(*) FROM slack_messages WHERE org_id = ? AND demo_run = ?) < ${MAX_POSTS_PER_RUN}
           ON CONFLICT (card_id) DO NOTHING`
        )
        .bind(card.card_id, scope.org_id, scope.demo_run, new Date(now).toISOString(), new Date(now - 86_400_000).toISOString(), scope.org_id, scope.demo_run)
        .run();
      if (claimed.meta.changes !== 1) {
        console.warn("slack: card not posted (already posted, or over the posting limit)");
        return;
      }
      const ts = (await this.#call("chat.postMessage", { ...cardMessage(card, "pending"), unfurl_links: false, unfurl_media: false }))?.ts;
      if (typeof ts !== "string") return;
      await this.deps.db.prepare("UPDATE slack_messages SET message_ts = ? WHERE card_id = ?").bind(ts, card.card_id).run();
      // Someone may have decided in the inbox before the message had an ID to redraw.
      if ((await this.deps.cards.byId(card.card_id, this.deps.now()))?.status !== "pending") await this.sync(card.card_id);
    } catch (error) {
      console.error("slack: card not posted", (error as Error)?.message);
    }
  }

  /** Redraw a card's message from the stored card. Never throws. */
  async sync(card_id: string): Promise<void> {
    try {
      const sent = await this.deps.db.prepare("SELECT message_ts FROM slack_messages WHERE card_id = ?").bind(card_id).first<{ message_ts: string | null }>();
      const row = sent?.message_ts ? await this.deps.cards.byId(card_id, this.deps.now()) : null;
      if (row) await this.#call("chat.update", { ts: sent!.message_ts, ...cardMessage(row.card, row.status) });
    } catch (error) {
      console.error("slack: message not updated", (error as Error)?.message);
    }
  }

  /** POST /api/slack/interactions. No session: Slack's signature authenticates it. */
  async interaction(request: Request, schedule: (work: Promise<unknown>) => void): Promise<Response> {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) throw new ProblemError("invalidRequest", { detail: "body too large" });
    const signed = await verifySlackSignature(raw, request.headers.get("x-slack-request-timestamp"), request.headers.get("x-slack-signature"), this.deps.config.signingSecret, Math.floor(this.deps.now() / 1000));
    if (!signed) throw new ProblemError("sessionRequired", { detail: "This is not a valid signed request from Slack." });
    const click = clickFrom(raw);
    if (click) schedule(this.#decide(click));
    return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  }

  async #decide(click: Click): Promise<void> {
    const { config, db, cards, approvals, checkout, now } = this.deps;
    if (click.user !== config.approver) return this.#tell(click.user, "Only the named approver can decide purchases here. Nothing was changed.");
    let refused: string | null = null;
    let unclear = false;
    try {
      const row = await cards.byId(click.card_id, now());
      if (!row || row.org_id !== DEMO_ORG) return await this.#tell(click.user, "That approval card doesn't exist. Nothing was changed.");
      // "Reset demo" retires a run's spend; its open cards would otherwise look approvable here for ever.
      const spend = await db.prepare("SELECT active FROM spend_records WHERE requisition_id = ?").bind(row.requisition_id).first<{ active: number }>();
      if (row.status === "pending" && spend?.active !== 1) return await this.#tell(click.user, "That demo run was reset, so there is nothing to decide. Nothing was changed.");
      const { sub, role } = DEMO_PERSONAS.manager;
      const persona = { actor_id: sub, role, org_id: row.org_id, demo_run: row.demo_run };
      await approvals.decide(persona, crypto.randomUUID(), click.card_id, { decision: click.decision, decision_digest: click.decision_digest }, "slack");
    } catch (error) {
      if (error instanceof ProblemError) refused = `Refused: ${error.options.detail ?? "this card can't be decided that way now."}`;
      else {
        unclear = true;
        console.error("slack: decision failed", (error as Error)?.message);
      }
    }
    // The stored card says what happened, even after an error: redraw it, and start an approved purchase (it starts once).
    const after = await cards.byId(click.card_id, now()).catch(() => null);
    if (unclear && (!after || after.status === "pending")) refused = "No clear result. You can click again: a purchase can only be decided once.";
    await Promise.all([this.sync(click.card_id), after?.status === "approved" ? checkout?.start(after.requisition_id) : null, refused ? this.#tell(click.user, refused) : null]);
  }

  /** A note only `user` sees. */
  async #tell(user: string, text: string): Promise<void> {
    await this.#call("chat.postEphemeral", { user, text }).catch((error: unknown) => console.error("slack: note not sent", (error as Error)?.message));
  }

  /** One Web API call to the approvals channel; null if Slack refused it. Logs Slack's error code, never the token. */
  async #call(method: "chat.postMessage" | "chat.update" | "chat.postEphemeral", body: Record<string, unknown>): Promise<{ ts?: unknown } | null> {
    const response = await (this.deps.fetch ?? ((url, init) => fetch(url, init)))(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.deps.config.token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: this.deps.config.channel, ...body }),
      redirect: "manual",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS)
    });
    const answer = response.ok ? ((await response.json()) as { ok?: unknown; error?: unknown; ts?: unknown }) : null;
    if (answer?.ok === true) return answer;
    console.error(`slack: ${method} refused`, answer ? String(answer.error).slice(0, 80) : `HTTP ${response.status}`);
    return null;
  }
}
