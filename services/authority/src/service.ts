/**
 * The authority core (design §2.3 steps 1–5, build plan WS4 Day 4): create requisition with the
 * pre-check, quote intake with one deterministic counter-offer round, deterministic award with the
 * final policy decision, request-ID idempotency and status lookup.
 *
 * Invariants:
 *   - Every write is keyed by its request ID (= Idempotency-Key). Same key + same body → the stored
 *     ack with replayed: true and nothing runs again; same key + different body → 409.
 *   - Each step commits in one D1 batch (one transaction), so status never shows half a step.
 *   - A downstream call whose outcome is unknown (supplier timeout) is recorded as outcome_unknown
 *     and never retried: not by the authority, and not by a new quote round under a new request ID
 *     (the requisition stays at outcome_unknown; the requester starts a new requisition).
 *   - A quote round whose background work died (isolate gone) is moved to outcome_unknown by the
 *     next status lookup once it is older than quoteRoundStaleMs.
 *   - Authn, org and role checks run before anything else, idempotency replays included. Reads are
 *     scoped to the caller's org; another org's IDs look exactly like unknown ones.
 *   - Spend history and budget are scoped to the session's demo run (sandbox tenant).
 *   - Policy runs here only (Cedar + policy-guard). The pre-check is provisional; the award decides
 *     the final tier (decision 15). Jev can only raise (decisions.ts).
 *   - Decisions read schema fields and signed quote fields only: never supplier_note, peer answers
 *     or model text.
 *
 * Not today (TODOs with build-plan day): solo mode (Day 11);
 * closed mandate and card (WS2/WS5, Day 5–6); QBO and MCP (WS8,
 * Day 11). The API works with no MCP: nothing here calls or needs it.
 */
import {
  CONTRACT_VERSION,
  type Category,
  type DecisionClient,
  type DecisionRequest,
  type Id,
  type IdentityCheck,
  type J2Request,
  type Money,
  type OfacResult,
  type OutcomeLevel,
  type Party,
  type PolicyEngine,
  type PolicyInput,
  type PolicyOutcome,
  type PurchaseSummary,
  type QuoteLine,
  type ReasonCode,
  type ReceiptCheck,
  type ReceiptId,
  type SanctionsList,
  type Requisition,
  type RequestState,
  type RequestStatus,
  type SignedQuotePayload,
  type Supplier,
  type VolumeRule,
  type WriteAck,
  type WriteAction
} from "@spendwrit/contracts";
import { aggregateHistory, jcs, PolicyInputError, quotesForTotal, type PolicyConfig, type SpendRecord } from "@spendwrit/policy-guard";
import { isUniqueViolation, type D1PreparedStatementLike } from "./d1.js";
import { isChair, purchaseCategories } from "./categories.js";
import { cashLikeCheck, hasCashLikeItem } from "./cash-like.js";
import { applyJev, askJev, mergeRules, NoOpinionDecisionClient, type JevAnswer } from "./decisions.js";
import { ProblemError } from "./http.js";
import { ID_PATTERN, REQUEST_ID_PATTERN, type IdSource } from "./ids.js";
import { verifyAgentFacts } from "./agentfacts.js";
import { applicableVolumeRule, counteredLines, revisionHonoursCounter, sha256b64uOf, verifySignedQuote, type QuoteExpectation } from "./quotes.js";
import { payoutDigest, type PayoutAnswer, type PayoutReading, type Payouts } from "./payout.js";
import { purchaseSummary } from "./purchase-summary.js";
import { OFAC_CODE, sanctionsCheck, type Sanctions, type Screening } from "./sanctions.js";
import type { ReceiptDraft, ReceiptLog, ReceiptScope, StageCondition } from "./receipts.js";
import { awardDigest, WITHIN_LIMIT, withinLimit, type AwardFacts } from "./allowance.js";
import { ApprovalStore, buildCard, cardDigest, type StoredCard } from "./approvals.js";
import type { Persona } from "./session.js";
import { DEFAULT_DEMO_RUN, quarterOf, type Next, type RequestRow, type SpendRow, type Store, type VendorRow } from "./store.js";
import { demoTestCheck, fitsTest, isDemoTest, needsReset, type DemoTest } from "./demo-tests.js";
import { signerKid } from "./supplier-files.js";
import { SUPPLIER_DIRECTORY, type QuoteRequestBody, type SupplierClient, type SupplierReply } from "./suppliers.js";
import { validateCreateRequisition, validateRequestQuotes } from "./validate.js";

export interface AuthorityDeps {
  store: Store;
  payouts: Payouts;
  engine: PolicyEngine;
  decisions: DecisionClient;
  receipts: ReceiptLog;
  /** Null where no supplier client is configured (production until WS6 lands). */
  suppliers: SupplierClient | null;
  sanctions: Pick<Sanctions, "screen">;
  ids: IdSource;
  /** Milliseconds since the epoch. */
  now: () => number;
  config: PolicyConfig;
  runtimeVersion: string;
  buyerOrigin: `https://${string}`;
  supplierTimeoutMs: number;
  jevDeadlineMs: number;
  /**
   * A quote round still at quotes_requested after this long is treated as dead and reported as
   * outcome_unknown on the next status lookup. Workers end waitUntil work 30 s after the response,
   * so the default (120 s) is well past any live round. Default 120000.
   */
  quoteRoundStaleMs?: number;
  /** The same recovery for a stopped checkout (Checkout.recover). True if it recorded an outcome. */
  recoverCheckout?: (row: RequestRow) => Promise<boolean>;
  /** Called with each new approval card once it is stored (Slack). Must not throw. */
  onCard?: (card: StoredCard, scope: ReceiptScope) => Promise<void>;
  /** DEMO_TESTS = "on" (demo-tests.ts). Off, a purchase that asks to be a test is refused. */
  demoTests?: boolean;
  /** An award within the requester's limit was made and its receipt is written: it may be bought now. */
  onAllowed?: (requisition_id: string) => Promise<void>;
}

export interface WriteResult {
  status: 200 | 201 | 202;
  ack: WriteAck;
}

const REQUESTER_ROLES = new Set(["requester", "manager", "owner", "solo_owner"]);
const SPLIT_WINDOW_MS = 14 * 86_400_000;
const DEFAULT_QUOTE_ROUND_STALE_MS = 120_000;
/** Workers end background work 30 s after the response; a checkout, which first reads the payout details, may need most of that. */
const CHECKOUT_AFTER_ROUND_MS = 3_000;
/** Placeholder IDs for a policy dry run (never stored; the nil-like UUID v4 is never a browser request ID). */
const DRY_RUN_REQUEST_ID = "00000000-0000-4000-8000-000000000000";
const DRY_RUN_REQUISITION_ID = "req_dry_run";
/** J3 codes that exclude a quote; listed on the award decision to explain the exclusion (S15). */
const J3_EXCLUSION_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["J3_SUBSTITUTE", "J3_MISMATCH"]);

/** Codes of the first award decision that say how the supplier was chosen. They raise nothing, and stay true when the purchase is held later. */
const EXPLAINS: ReadonlySet<ReasonCode> = new Set<ReasonCode>([...J3_EXCLUSION_CODES, "AWARD_BEST_COMPLIANT", "NEGOTIATION_COUNTER_APPLIED", "J5_INJECTION_QUARANTINED"]);

/** decision-request.json caps J2's recent requests at 50 and a description at 200 characters. */
const MAX_RECENT = 50;
/** The contract's limit for one description. One item's always fits. */
const MAX_DESCRIPTION = 200;
/** Questions sent at once. The Workers runtime makes more wait, and each question's clock would run meanwhile. */
const ASK_AT_ONCE = 6;

/** The most J2 questions one purchase may cost. What doesn't fit goes to a person. */
const MAX_J2_CALLS = 12;

/** A purchase's items ("a; b; c") in as few pieces as fit the contract. Nothing is cut off. */
function pieces(items: string): string[] {
  const out: string[] = [];
  for (const item of items.split("; ")) {
    const last = out.at(-1);
    if (last !== undefined && last.length + 2 + item.length <= MAX_DESCRIPTION) out[out.length - 1] = `${last}; ${item}`;
    else out.push(item);
  }
  const full = out.filter((p) => p.trim() !== "");
  return full.length > 0 ? full : [items];
}

/** Promise.all over `items`, with at most `limit` running at a time. Keeps the order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The check to put on the receipt when a question was asked several times: a failed one if there is one. */
const worst = (answers: readonly JevAnswer[]) => (answers.find((a) => a.check.result === "fail") ?? answers[0]!).check;
const NOT_ASKED = new NoOpinionDecisionClient();
const NO_ANSWER: DecisionClient = {
  isAvailable: async () => false,
  decide: async () => {
    throw new Error("not asked: too much to compare");
  }
};

/** The persona's sandbox demo run (DEFAULT_DEMO_RUN when the session names none). */
export function demoRun(persona: Persona): string {
  return persona.demo_run ?? DEFAULT_DEMO_RUN;
}

export function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function money(amount_minor: number, currency: Money["currency"]): Money {
  return { amount_minor, currency };
}

function stateFor(outcome: OutcomeLevel): { state: RequestState; next: Next } {
  switch (outcome) {
    case "BLOCK":
      return { state: "blocked", next: "none" };
    case "APPROVE_WITHIN_LIMIT":
      // Nobody has to approve it: checkout starts from the signed award receipt (allowance.ts).
      return { state: "awarded", next: "system" };
    case "NEEDS_MANAGER":
      return { state: "pending_approval", next: "manager" };
    case "NEEDS_OWNER":
      return { state: "pending_approval", next: "owner" };
    case "ESCALATE_REVIEW":
      return { state: "pending_approval", next: "reviewer" };
  }
}

/** The unit price the category band is checked against: the line furthest outside the band. */
function priceUnderTest(lines: readonly QuoteLine[], low: number, high: number): number {
  const units = lines.map((l) => l.unit_amount.amount_minor);
  const max = Math.max(...units);
  const min = Math.min(...units);
  if (max > high) return max;
  if (min < low) return min;
  return max;
}

interface QuoteAssessment {
  quote_request_id: string;
  supplier: Supplier;
  reply: SupplierReply["kind"];
  jws: string | null;
  quote_hash: string | null;
  payload: SignedQuotePayload | null;
  compliant: boolean;
  codes: ReasonCode[];
  checks: ReceiptCheck[];
  answers: JevAnswer[];
  vendor: Payee | null;
  /** What the supplier's AgentFacts showed, and the file. Null until the quote itself is verified. */
  identity: IdentityCheck | null;
  agentfacts_jws: string | null;
  /** What the supplier's payout details showed (payout.ts). Null until the quote itself is verified. */
  payout: PayoutReading | null;
  /** After the counter round. */
  final_lines: QuoteLine[];
  final_total: number;
  final_hash: string | null;
  revised_jws: string | null;
  rule: VolumeRule | null;
  counter_applied: boolean;
  /** Until when the supplier honours the final lines. */
  valid_until: string | null;
}

/** What the requester asked for, for the card. */
const noteFor = (requisition: Requisition) => `Asked for: ${requisition.items.map((i) => `${i.quantity} x ${i.description}`).join("; ")}`;

/** The change an owner has to confirm, as the card shows it. */
function changeOn({ details }: PayoutReading, test: boolean): NonNullable<StoredCard["payout_change"]> {
  return { before: details!.known_ref, now: details!.account_ref, changed_at: details!.changed_at, test };
}

/** A registered supplier with what the sanctions list says about its name now. */
type Payee = Omit<VendorRow, "ofac"> & { ofac: OfacResult; list: SanctionsList };
/** The strictest first. A person's own finding is never softened by the list, nor the other way round. */
const OFAC_STRICTEST: readonly OfacResult[] = ["match", "grey_band", "unavailable", "clear"];

export class AuthorityService {
  constructor(private readonly deps: AuthorityDeps) {}

  private get store(): Store {
    return this.deps.store;
  }

  private nowIso(): string {
    return timestamp(this.deps.now());
  }

  private async bodyHash(action: WriteAction, value: unknown): Promise<string> {
    return sha256b64uOf(jcs({ action, value }));
  }

  /**
   * Same key seen before: replay the stored ack, or refuse a different request under the same key.
   * Called only after the caller passed authn, org and role checks; the key is also bound to the
   * actor and org that first used it, so nobody else can read an ack by replaying its key.
   */
  private replayOrConflict(persona: Persona, existing: RequestRow, action: WriteAction, hash: string): WriteResult {
    const sameCaller = existing.actor_id === persona.actor_id && (existing.org_id === null || existing.org_id === persona.org_id);
    if (!sameCaller || existing.action !== action || existing.body_hash !== hash) {
      throw new ProblemError("idempotencyKeyReused", { request_id: existing.request_id, detail: "Use a new request ID for a different request; to learn what happened to this one, read its status." });
    }
    return { status: 200, ack: { ...existing.ack, replayed: true } };
  }

  /** The step's receipt as a statement for its D1 batch: the step and its receipt commit together. */
  private receipt(scope: ReceiptScope, draft: Omit<ReceiptDraft, "synthetic">, onlyIf?: StageCondition): D1PreparedStatementLike {
    return this.deps.receipts.stage(scope, { ...draft, synthetic: true }, onlyIf);
  }

  private async scopeOf(requisition: Pick<Requisition, "org_id" | "requisition_id">): Promise<ReceiptScope> {
    return { org_id: requisition.org_id, demo_run: await this.store.demoRunOf(requisition.requisition_id) };
  }

  /** Null for a supplier that isn't registered. `signed_name` is the name on its quote, if there is one. */
  private async payee(merchant_id: string, signed_name?: string): Promise<Payee | null> {
    const vendor = await this.store.vendor(merchant_id);
    if (!vendor) return null;
    const screened: Screening[] = [];
    for (const name of new Set([vendor.name, signed_name ?? vendor.name])) screened.push(await this.deps.sanctions.screen(name));
    const ofac = OFAC_STRICTEST.find((r) => r === vendor.ofac || screened.some((s) => s.result === r))!;
    const same = screened.filter((s) => s.result === ofac);
    const entries = [...new Set(same.flatMap((s) => s.list.entries ?? []))].slice(0, 5);
    return { ...vendor, ofac, list: { ...(same[0] ?? screened[0]!).list, ...(entries.length > 0 ? { entries } : {}) } };
  }

  private versions(outcome?: PolicyOutcome): PolicyOutcome["versions"] {
    return outcome?.versions ?? { policy_version: this.deps.config.policy_version, model_version: "none", runtime_version: this.deps.runtimeVersion, contract_version: CONTRACT_VERSION };
  }

  private jevRequest<K extends DecisionRequest["kind"]>(kind: K, request_id: string, input: Extract<DecisionRequest, { kind: K }>["input"]): DecisionRequest {
    return { decision_id: this.deps.ids.next("dec"), request_id, kind, input, deadline_ms: this.deps.jevDeadlineMs, requested_at: this.nowIso(), synthetic: true } as DecisionRequest;
  }

  private async policyContext(org_id: string, demo_run: string, category: Category, evaluated_at: string, excludeRequisition: string | null, merchant_id?: string, readOnly = false) {
    const flags = await this.store.orgFlags(org_id, demo_run);
    if (!flags) {
      throw new PolicyInputError(`no settings for ${org_id}`);
    }
    // A purchase whose approval ran out is not spend, whether or not anyone has looked at its card.
    if (!readOnly) await new ApprovalStore(this.store).recordExpired({ org_id, demo_run }, this.deps.now());
    const since = timestamp(Date.parse(evaluated_at) - SPLIT_WINDOW_MS - 86_400_000);
    const spend = (await this.store.recentSpend(org_id, demo_run, since)).filter((s) => s.requisition_id !== excludeRequisition);
    // A purchase counts in every category it was checked under.
    const records: SpendRecord[] = spend.filter((s) => s.categories.includes(category)).map((s) => {
      const r: SpendRecord = { request_id: s.request_id, org_id: s.org_id, category, amount: money(s.amount_minor, s.currency), created_at: s.created_at, requester_id: s.requester_id as SpendRecord["requester_id"] & string };
      if (s.merchant_id) r.merchant_id = s.merchant_id;
      return r;
    });
    const subject: Parameters<typeof aggregateHistory>[1] = { request_id: "00000000-0000-4000-8000-000000000000", org_id, category, evaluated_at };
    if (merchant_id) subject.merchant_id = merchant_id;
    const history = aggregateHistory(records, subject, this.deps.config);
    const period = quarterOf(evaluated_at);
    const remaining = await this.store.budgetRemaining(org_id, demo_run, period, this.deps.config.currency, excludeRequisition ?? "");
    return { flags, spend, history, budget: { period, remaining: money(remaining, this.deps.config.currency) } };
  }

  /**
   * The pre-check policy input. createRequisition and the MCP dry run (dryRunPolicy) both build it
   * here, so the dry run cannot drift from the rules a real requisition is decided by.
   */
  private precheckInput(args: { request_id: string; requisition_id: string; org_id: string; requester: PolicyInput["requester"]; category: Category; cash_like_item: boolean; amount: Money; ctx: Awaited<ReturnType<AuthorityService["policyContext"]>>; evaluated_at: string; payee?: PolicyInput["payee"] }): PolicyInput {
    const { ctx } = args;
    const input: PolicyInput = {
      request_id: args.request_id,
      requisition_id: args.requisition_id,
      org_id: args.org_id,
      stage: "precheck",
      requester: args.requester,
      category: args.category,
      cash_like_item: args.cash_like_item,
      amount: args.amount,
      quotes: { required_count: 0, compliant_count: 0 },
      history: ctx.history,
      budget: ctx.budget,
      flags: { kill_switch_active: ctx.flags.kill_switch_active, solo_mode: ctx.flags.solo_mode, strict_owner: ctx.flags.strict_owner },
      policy_version: this.deps.config.policy_version,
      evaluated_at: args.evaluated_at
    };
    if (args.payee) input.payee = args.payee;
    return input;
  }

  /** The rules under each of a purchase's categories; the strictest result holds. */
  private async evaluateEach(categories: readonly [Category, ...Category[]], inputFor: (category: Category) => Promise<PolicyInput>): Promise<PolicyOutcome> {
    const [first, ...rest] = categories;
    const outcomes: [PolicyOutcome, ...PolicyOutcome[]] = [await this.deps.engine.evaluate(await inputFor(first))];
    for (const category of rest) outcomes.push(await this.deps.engine.evaluate(await inputFor(category)));
    return mergeRules(outcomes);
  }

  // ================================================================ create_requisition

  async createRequisition(persona: Persona, request_id: string, raw: unknown, demo_test: string | null = null): Promise<WriteResult> {
    const parsed = validateCreateRequisition(raw);
    if (!parsed.ok) {
      throw new ProblemError("invalidRequest", { detail: parsed.detail, request_id });
    }
    const body = parsed.value;
    if (persona.org_id !== this.deps.config.org_id || !REQUESTER_ROLES.has(persona.role)) {
      throw new ProblemError("roleNotAllowed", { request_id, detail: `${persona.role} cannot create requisitions` });
    }
    if (demo_test !== null && (!isDemoTest(demo_test) || !fitsTest(demo_test, body.items))) {
      throw new ProblemError("invalidRequest", { request_id, detail: "This purchase is not one of the supplier tests. Nothing was created." });
    }
    const test = isDemoTest(demo_test) ? demo_test : null;
    const hash = await this.bodyHash("create_requisition", test ? { ...body, demo_test: test } : body);
    const existing = await this.store.getRequest(request_id);
    if (existing) {
      return this.replayOrConflict(persona, existing, "create_requisition", hash);
    }
    if (test && !this.deps.demoTests) {
      throw new ProblemError("demoTestRefused", { request_id, detail: "The supplier tests are switched off on this site. Nothing was created." });
    }
    if (body.budget_cap.currency !== this.deps.config.currency) {
      throw new ProblemError("policyInputRejected", { request_id, detail: `Only ${this.deps.config.currency} is supported on this site.` });
    }

    const created_at = this.nowIso();
    const requisition_id = this.deps.ids.next("req");
    const receipt_id = this.deps.ids.next("rcpt") as ReceiptId;
    const org_id = this.deps.config.org_id;
    const items: Requisition["items"] = body.items.map((item, index) => ({ line_id: `L${index + 1}`, description: item.description, quantity: item.quantity, requirements: item.requirements }));

    if (test) {
      const plain = purchaseCategories(items.map((i) => i.description), []);
      const { spend } = await this.policyContext(org_id, demoRun(persona), plain[0], created_at, null);
      if (needsReset(plain, body.budget_cap.amount_minor, spend, this.deps.config.doa.staff_max_minor)) {
        throw new ProblemError("demoTestRefused", { request_id, detail: "This demo already has a purchase of the same kind, and the split checks would look at the two together. Press Reset demo first, then run the test again. If the earlier one is still running, let it finish first. Nothing was created." });
      }
    }

    // Jev J1 (category, ledger account) and J2 (split intent across sessions and agents).
    const flagsForJev = await this.store.orgFlags(org_id);
    const strictOwner = flagsForJev?.strict_owner ?? false;
    const j1 = await mapLimit(items, ASK_AT_ONCE, (item) => askJev(this.deps.decisions, this.jevRequest("J1", request_id, { description: item.description, quantity: item.quantity }), strictOwner));
    const categories = purchaseCategories(items.map((i) => i.description), j1.map((answer) => answer.category));
    const [category] = categories;
    const cash_like_item = hasCashLikeItem(items);
    const run = demoRun(persona);
    const ctx = await this.policyContext(org_id, run, category, created_at, null);
    const recent: J2Request[] = ctx.spend.flatMap((s: SpendRow) =>
      pieces(s.description).map((description) => {
        const r: J2Request = { request_id: s.request_id, description, category: s.category, amount: money(s.amount_minor, s.currency), requester_id: s.requester_id as J2Request["requester_id"], created_at: s.created_at };
        if (s.merchant_id) r.merchant_id = s.merchant_id;
        return r;
      })
    );
    // Not asked when there is nothing to link to, or when this and every recent purchase together stay
    // within the staff limit. Compared with that limit, not this cap's tier: the award may come out lower.
    const together = ctx.spend.reduce((sum, s) => sum + s.amount_minor, body.budget_cap.amount_minor);
    const matters = ctx.spend.length > 0 && together > this.deps.config.doa.staff_max_minor;
    const wanted = items.map((i) => i.description).join("; ");
    // Every piece of this purchase against every recent one, in as many questions as that takes.
    const batches = Array.from({ length: Math.max(1, Math.ceil(recent.length / MAX_RECENT)) }, (_, i) => recent.slice(i * MAX_RECENT, (i + 1) * MAX_RECENT));
    const compare = pieces(wanted).flatMap((description) => batches.map((batch) => ({ description, batch })));
    const askJ2 = (client: DecisionClient, { description, batch }: (typeof compare)[number]) =>
      askJev(client, this.jevRequest("J2", request_id, { current: { request_id, description, category, amount: body.budget_cap, requester_id: persona.actor_id, created_at }, recent: batch }), strictOwner);
    const j2 = await mapLimit(compare.slice(0, MAX_J2_CALLS), ASK_AT_ONCE, (part) => askJ2(matters ? this.deps.decisions : NOT_ASKED, part));
    // Skipped answers (the check is off, or not needed) leave nothing open. Otherwise the rest counts as unanswered.
    if (compare.length > MAX_J2_CALLS && j2.some((a) => a.response !== null)) j2.push(await askJ2(NO_ANSWER, compare[MAX_J2_CALLS]!));

    let rules: PolicyOutcome;
    try {
      rules = await this.evaluateEach(categories, async (c) =>
        this.precheckInput({ request_id, requisition_id, org_id, requester: { actor_id: persona.actor_id, role: persona.role }, category: c, cash_like_item, amount: body.budget_cap, ctx: c === category ? ctx : await this.policyContext(org_id, run, c, created_at, null), evaluated_at: created_at })
      );
    } catch (error) {
      if (error instanceof PolicyInputError) {
        throw new ProblemError("policyInputRejected", { request_id, detail: error.message });
      }
      throw error;
    }
    const decision = await applyJev(rules, [...j1, ...j2], { strictOwner });
    const { state, next } = decision.outcome === "BLOCK" ? { state: "blocked" as const, next: "none" as const } : { state: "prechecked" as const, next: "requester" as const };

    const requisition: Requisition = { requisition_id, request_id, receipt_id, org_id, requester: { actor_id: persona.actor_id, role: persona.role }, source: "assisted", items, budget_cap: body.budget_cap, need_by: body.need_by, category, created_at, contract_version: CONTRACT_VERSION, synthetic: true };
    if (body.delivery_postcode !== undefined) requisition.delivery_postcode = body.delivery_postcode;
    const ack: WriteAck = { request_id, receipt_id, action: "create_requisition", state, requisition_id, accepted_at: created_at, replayed: false };

    const actor = { actor_id: persona.actor_id, role: persona.role };
    const scope: ReceiptScope = { org_id, demo_run: run };
    try {
      await this.store.db.batch([
        this.store.insertRequest({ request_id, action: "create_requisition", org_id, body_hash: hash, actor_id: persona.actor_id, requisition_id, receipt_id, state, outcome: decision.outcome, reason_codes: decision.reason_codes, next, ack, created_at }),
        this.store.insertRequisition(requisition, state),
        ...(test ? [this.store.insertDemoTest(requisition_id, test)] : []),
        this.store.insertDecision(decision, 0),
        this.store.insertSpend({ requisition_id, request_id, org_id, category, categories, merchant_id: null, amount_minor: body.budget_cap.amount_minor, currency: body.budget_cap.currency, requester_id: persona.actor_id, description: wanted, created_at, demo_run: run }, state !== "blocked"),
        this.receipt(scope, { receipt_id, request_id, event: "requisition_created", actor, subject: { requisition_id }, amount: body.budget_cap, checks: test ? [demoTestCheck(test)] : [], versions: decision.versions, recorded_at: created_at }),
        this.receipt(scope, {
          receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
          request_id,
          event: "precheck_decided",
          actor: { actor_id: "svc_authority", role: "system" },
          subject: { requisition_id, decision_id: decision.decision_id },
          amount: body.budget_cap,
          outcome: decision.outcome,
          reason_codes: decision.reason_codes,
          checks: [{ check: "policy.precheck", result: decision.outcome === "BLOCK" ? "fail" : "pass" }, cashLikeCheck(cash_like_item), worst(j1), worst(j2)],
          versions: decision.versions,
          recorded_at: created_at
        })
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) {
        // A concurrent request with the same key committed first.
        const winner = await this.store.getRequest(request_id);
        if (winner) return this.replayOrConflict(persona, winner, "create_requisition", hash);
      }
      throw error;
    }

    await this.deps.receipts.flush(scope);
    return { status: 201, ack };
  }

  // ================================================================ request_quotes

  async requestQuotes(persona: Persona, request_id: string, requisition_id: string, raw: unknown, schedule: (work: Promise<unknown>) => void): Promise<WriteResult> {
    if (!ID_PATTERN.test(requisition_id)) {
      throw new ProblemError("notFound", { request_id, detail: "No such requisition." });
    }
    const parsed = validateRequestQuotes(raw);
    if (!parsed.ok) {
      throw new ProblemError("invalidRequest", { detail: parsed.detail, request_id });
    }
    // Org, demo run and role first: a replay must not answer a caller who could not make the request.
    // Another demo run's requisition (another judge-mode visitor's) answers like an unknown one.
    const found = await this.store.getRequisition(requisition_id);
    if (!found || found.requisition.org_id !== persona.org_id || (await this.store.demoRunOf(requisition_id)) !== demoRun(persona)) {
      throw new ProblemError("notFound", { request_id, detail: "No such requisition." });
    }
    const requisition = found.requisition;
    const isRequester = requisition.requester.actor_id === persona.actor_id;
    if (!REQUESTER_ROLES.has(persona.role) || (!isRequester && persona.role === "requester")) {
      throw new ProblemError("roleNotAllowed", { request_id, detail: "Only the requester (or a manager or owner) can ask for quotes." });
    }
    const hash = await this.bodyHash("request_quotes", { requisition_id, ...parsed.value });
    const existing = await this.store.getRequest(request_id);
    if (existing) {
      return this.replayOrConflict(persona, existing, "request_quotes", hash);
    }
    if (found.state === "outcome_unknown") {
      // Never re-run a round whose outcome is unknown, not even under a new request ID: suppliers
      // may have acted on it. Fail closed with the state it already has.
      throw new ProblemError("quoteRoundRefused", { request_id, reason_code: "OUTCOME_UNKNOWN", detail: "The last quote round's outcome is unknown; it is never re-run. Read its status, or start a new requisition." });
    }
    if (!this.deps.suppliers) {
      throw new ProblemError("suppliersUnavailable", { request_id });
    }
    const precheck = await this.store.latestDecision(requisition_id);
    if (!precheck || precheck.outcome === "BLOCK") {
      throw new ProblemError("quoteRoundRefused", { request_id, reason_code: precheck?.reason_codes[0] ?? "QUOTE_REQUEST_DENIED", detail: "The requisition is blocked." });
    }

    const at = this.nowIso();
    const receipt_id = this.deps.ids.next("rcpt") as ReceiptId;
    const ack: WriteAck = { request_id, receipt_id, action: "request_quotes", state: "quotes_requested", requisition_id, accepted_at: at, replayed: false };
    const sent = parsed.value.supplier_ids.map((id) => ({ quote_request_id: this.deps.ids.next("qrq"), supplier: SUPPLIER_DIRECTORY[id] }));
    // outcome_unknown is deliberately not here: an unknown round is never re-run (see above).
    const allowed: RequestState[] = ["prechecked"];

    // The request row is inserted only while the requisition is in an allowed state; the rest of the
    // batch depends on it, so a refused round writes nothing. A duplicate key fails the whole batch.
    const insertRequest = this.store.db
      .prepare(
        `INSERT INTO requests (request_id, action, org_id, body_hash, actor_id, requisition_id, receipt_id, state, outcome, reason_codes, next, ack_json, created_at, updated_at)
         SELECT ?, 'request_quotes', ?, ?, ?, ?, ?, 'quotes_requested', NULL, '[]', 'supplier', ?, ?, ? WHERE EXISTS (SELECT 1 FROM requisitions WHERE requisition_id = ? AND state IN (${allowed.map(() => "?").join(", ")}))`
      )
      .bind(request_id, persona.org_id, hash, persona.actor_id, requisition_id, receipt_id, JSON.stringify(ack), at, at, requisition_id, ...allowed);
    const statements: D1PreparedStatementLike[] = [insertRequest, this.store.claimQuoteRound(requisition_id, allowed)];
    for (const s of sent) {
      statements.push(
        this.store.db
          .prepare("INSERT INTO quote_requests (quote_request_id, request_id, requisition_id, merchant_id, state, sent_at, updated_at) SELECT ?, ?, ?, ?, 'sent', ?, ? WHERE EXISTS (SELECT 1 FROM requests WHERE request_id = ? AND action = 'request_quotes')")
          .bind(s.quote_request_id, request_id, requisition_id, s.supplier.merchant_id, at, at, request_id)
      );
    }
    const scope: ReceiptScope = { org_id: requisition.org_id, demo_run: demoRun(persona) };
    const actor = { actor_id: persona.actor_id, role: persona.role };
    // Queued only if the request row above was written: a refused round leaves no receipt either.
    statements.push(
      this.receipt(
        scope,
        { receipt_id, request_id, event: "quotes_requested", actor, subject: { requisition_id }, checks: sent.map(() => ({ check: "quote.request_sent", result: "pass" as const })), versions: this.versions(precheck), recorded_at: at },
        { select: "SELECT 1 FROM requests WHERE request_id = ? AND receipt_id = ?", values: [request_id, receipt_id] }
      )
    );
    let results: unknown[];
    try {
      results = await this.store.db.batch(statements);
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = await this.store.getRequest(request_id);
        if (winner) return this.replayOrConflict(persona, winner, "request_quotes", hash);
      }
      throw error;
    }
    if (((results[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0) === 0) {
      throw new ProblemError("quoteRoundRefused", { request_id, detail: `Quotes were already requested for this requisition (state ${found.state}).` });
    }

    await this.deps.receipts.flush(scope);
    schedule(this.collectAndAward(request_id, requisition, precheck, sent));
    return { status: 202, ack };
  }

  /** Runs after the 202: ask, verify, counter once, award, decide. Never retries an unknown outcome. */
  async collectAndAward(request_id: string, requisition: Requisition, precheck: PolicyOutcome, sent: { quote_request_id: string; supplier: Supplier }[]): Promise<void> {
    try {
      await this.collectAndAwardUnsafe(request_id, requisition, precheck, sent);
    } catch (error) {
      console.error("authority: quote round failed", (error as Error).message);
      const at = this.nowIso();
      const scope = await this.scopeOf(requisition);
      await this.store.db.batch([
        this.store.updateRequestState(request_id, "outcome_unknown", null, ["OUTCOME_UNKNOWN"], "requester", at),
        this.store.updateRequisitionState(requisition.requisition_id, "outcome_unknown"),
        this.receipt(scope, { receipt_id: this.deps.ids.next("rcpt") as ReceiptId, request_id, event: "outcome_unknown", actor: { actor_id: "svc_authority", role: "system" }, subject: { requisition_id: requisition.requisition_id }, reason_codes: ["OUTCOME_UNKNOWN"], checks: [{ check: "quote.round", result: "fail", reason_code: "OUTCOME_UNKNOWN" }], versions: this.versions(precheck), recorded_at: at })
      ]);
      await this.deps.receipts.flush(scope);
    }
  }

  private async call(work: (signal: AbortSignal) => Promise<SupplierReply>): Promise<SupplierReply> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<SupplierReply>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: "unknown", detail: "no answer before the deadline" });
      }, this.deps.supplierTimeoutMs);
    });
    try {
      return await Promise.race([work(controller.signal).catch((error: unknown) => ({ kind: "unknown", detail: String((error as Error)?.message ?? error) }) as SupplierReply), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async assess(request_id: string, requisition: Requisition, qr: { quote_request_id: string; supplier: Supplier }, reply: SupplierReply, agentFacts: Promise<string | null>, payout: Promise<PayoutAnswer | null>, scope: ReceiptScope, strictOwner: boolean): Promise<QuoteAssessment> {
    const a: QuoteAssessment = { quote_request_id: qr.quote_request_id, supplier: qr.supplier, reply: reply.kind, jws: null, quote_hash: null, payload: null, compliant: false, codes: [], checks: [], answers: [], vendor: null, identity: null, agentfacts_jws: null, payout: null, final_lines: [], final_total: 0, final_hash: null, revised_jws: null, rule: null, counter_applied: false, valid_until: null };
    if (reply.kind === "unknown") {
      a.codes.push("OUTCOME_UNKNOWN");
      a.checks.push({ check: "quote.reply", result: "fail", reason_code: "OUTCOME_UNKNOWN" });
      return a;
    }
    if (reply.kind === "denied") {
      a.codes.push("QUOTE_REQUEST_DENIED");
      a.checks.push({ check: "quote.reply", result: "fail", reason_code: "QUOTE_REQUEST_DENIED" });
      return a;
    }
    a.jws = reply.jws;
    const expectation: QuoteExpectation = { quote_request_id: qr.quote_request_id, request_id, merchant_id: qr.supplier.merchant_id, name: qr.supplier.name, origin: qr.supplier.origin, currency: requisition.budget_cap.currency, items: requisition.items, now_ms: this.deps.now() };
    const keys = await this.deps.suppliers!.keys(qr.supplier.merchant_id).catch(() => []);
    const verdict = await verifySignedQuote(reply.jws, keys, expectation);
    a.checks.push(...verdict.checks);
    a.quote_hash = verdict.quote_hash;
    if (!verdict.ok) {
      a.codes.push(verdict.reason_code);
      return a;
    }
    const payload = verdict.payload;
    a.payload = payload;
    a.final_lines = payload.lines;
    a.valid_until = payload.valid_until;
    a.final_total = payload.totals.total.amount_minor;
    a.final_hash = verdict.quote_hash;

    // Vendor registry: verified vendor, and its name against the sanctions list. Its AgentFacts flag can only switch a supplier
    // off: the supplier's own signed file, read during this round, has to check out as well.
    const listed = await this.payee(qr.supplier.merchant_id, payload.supplier.name);
    a.agentfacts_jws = await agentFacts;
    const identity = await verifyAgentFacts(a.agentfacts_jws, keys, qr.supplier, verdict.kid, this.deps.now());
    a.identity = identity.result;
    a.checks.push(...identity.checks);
    const vendor = listed && { ...listed, agentfacts_valid: listed.agentfacts_valid && identity.result === "valid" };
    a.vendor = vendor;
    let compliant = true;
    if (!vendor || !vendor.verified) {
      a.codes.push("VENDOR_UNVERIFIED");
      compliant = false;
    } else if (!vendor.agentfacts_valid) {
      a.codes.push("VENDOR_AGENTFACTS_INVALID");
      compliant = false;
    } else {
      a.codes.push("VENDOR_VERIFIED");
    }
    a.checks.push({ check: "vendor.verified", result: vendor?.verified && vendor.agentfacts_valid ? "pass" : "fail" });
    if (vendor) {
      // A match makes the quote unusable. Anything else that isn't clear is for a person, if this quote wins.
      if (vendor.ofac === "match") compliant = false;
      if (vendor.ofac !== "clear") a.codes.push(OFAC_CODE[vendor.ofac]);
      a.checks.push(sanctionsCheck(vendor.ofac));
    }

    // Where it wants to be paid, compared with what this buyer last accepted. Changed details don't
    // make a quote unusable: they make the award wait for the owner.
    a.payout = await this.deps.payouts.check(scope, requisition.requisition_id, qr.supplier, await payout, keys, verdict.kid, this.deps.now());
    a.checks.push(...a.payout.checks);
    if (!a.payout.details) {
      a.codes.push("PAYOUT_DETAILS_UNVERIFIED");
      compliant = false;
    }

    // J3 per line: does the quoted item meet the requirements? J5 on the supplier's free text.
    // The note is asked about beside the first line. A quote without one has nothing to ask.
    // Up to three suppliers are assessed at the same time, so each gets a share of the limit.
    const note = payload.supplier_note;
    const questions = [
      ...(note !== undefined ? [this.jevRequest("J5", request_id, { text: note, source: "supplier_note" })] : []),
      ...payload.lines.map((line) => {
        const item = requisition.items.find((i) => i.line_id === line.requisition_line_id)!;
        return this.jevRequest("J3", request_id, { requested: { description: item.description, requirements: item.requirements }, quoted: { sku: line.sku, title: line.title, attributes: line.attributes ?? [] } });
      })
    ];
    const answers = await mapLimit(questions, ASK_AT_ONCE / 3, (question) => askJev(this.deps.decisions, question, strictOwner));
    for (const answer of [...answers.filter((j) => j.kind === "J3"), ...answers.filter((j) => j.kind === "J5")]) {
      a.answers.push(answer);
      a.checks.push(answer.check);
      if (answer.label === "substitute" || answer.label === "mismatch") compliant = false;
      // What a note says never makes a quote unusable: only the signed fields count.
      a.codes.push(...answer.codes.filter((c) => c.startsWith("J3_") || c === "J5_INJECTION_QUARANTINED"));
    }
    if (payload.totals.total.amount_minor > requisition.budget_cap.amount_minor) {
      // Over the requester's cap. No dedicated quote code yet (proposal P3: QUOTE_OVER_CAP).
      a.codes.push("BUDGET_EXCEEDED");
      a.checks.push({ check: "quote.within_cap", result: "fail", reason_code: "BUDGET_EXCEEDED" });
      compliant = false;
    }
    a.compliant = compliant;
    return a;
  }

  /** The one counter-offer round against the quote's own published volume rules. */
  private async counter(request_id: string, requisition: Requisition, a: QuoteAssessment): Promise<void> {
    const payload = a.payload!;
    const rule = applicableVolumeRule(payload.volume_rules, payload.lines);
    if (!rule) return;
    a.rule = rule;
    const expected = counteredLines(payload.lines, rule);
    const reply = await this.call((signal) => this.deps.suppliers!.counterOffer(a.supplier, { quote_request_id: a.quote_request_id, request_id, quote_id: payload.quote_id, quote_hash: a.quote_hash!, quote_jws: a.jws!, rule, lines: expected }, signal));
    if (reply.kind !== "quote") {
      a.checks.push({ check: "negotiation.counter", result: "skipped" });
      return;
    }
    const keys = await this.deps.suppliers!.keys(a.supplier.merchant_id).catch(() => []);
    // The key whose AgentFacts were checked has to sign the revision too.
    const sameKey = keys.filter((k) => k.kid === signerKid(a.jws!));
    const revised = await verifySignedQuote(reply.jws, sameKey, { quote_request_id: a.quote_request_id, request_id, merchant_id: a.supplier.merchant_id, name: a.supplier.name, origin: a.supplier.origin, currency: requisition.budget_cap.currency, items: requisition.items, now_ms: this.deps.now() });
    if (!revised.ok || !revisionHonoursCounter(payload, revised.payload, expected)) {
      a.checks.push({ check: "negotiation.counter", result: "fail" });
      return;
    }
    a.counter_applied = true;
    a.revised_jws = reply.jws;
    a.final_hash = revised.quote_hash;
    a.final_lines = revised.payload.lines;
    a.valid_until = revised.payload.valid_until;
    a.final_total = revised.payload.totals.total.amount_minor;
    a.checks.push({ check: "negotiation.counter", result: "pass", reason_code: "NEGOTIATION_COUNTER_APPLIED" });
  }

  private async collectAndAwardUnsafe(request_id: string, requisition: Requisition, precheck: PolicyOutcome, sent: { quote_request_id: string; supplier: Supplier }[]): Promise<void> {
    const started = this.deps.now();
    const suppliers = this.deps.suppliers!;
    const flags = await this.store.orgFlags(requisition.org_id);
    const strictOwner = flags?.strict_owner ?? false;
    const replyBy = timestamp(this.deps.now() + this.deps.supplierTimeoutMs);
    const test = this.deps.demoTests === true ? await this.store.demoTest(requisition.requisition_id) : null;
    const testOf = (supplier: Supplier, name: DemoTest) => (test === name && supplier.merchant_id === "spendwrit-supplier-c" ? name : undefined);
    const scope = await this.scopeOf(requisition);
    // Read beside the quotes, so that a slow file costs no extra time. A failed read is null, never a throw.
    const agentFacts = sent.map((qr) => suppliers.agentFacts(qr.supplier).catch(() => null));
    const payouts = sent.map((qr) => suppliers.payoutDetails(qr.supplier, testOf(qr.supplier, "payout_change")).catch(() => null));
    const replies = await Promise.all(
      sent.map((qr) => {
        const body: QuoteRequestBody = {
          quote_request_id: qr.quote_request_id,
          request_id,
          requisition_id: requisition.requisition_id,
          buyer: { org_id: requisition.org_id, origin: this.deps.buyerOrigin },
          supplier: { merchant_id: qr.supplier.merchant_id, origin: qr.supplier.origin },
          items: requisition.items,
          currency: requisition.budget_cap.currency,
          need_by: requisition.need_by,
          reply_by: replyBy,
          contract_version: CONTRACT_VERSION
        };
        return this.call((signal) => suppliers.requestQuote(qr.supplier, body, signal, testOf(qr.supplier, "supplier_note")));
      })
    );
    const assessed = await Promise.all(sent.map((qr, index) => this.assess(request_id, requisition, qr, replies[index]!, agentFacts[index]!, payouts[index]!, scope, strictOwner)));
    // At the same time: one after another, slow suppliers could outlast the Worker's background time.
    await Promise.all(assessed.filter((x) => x.compliant).map((a) => this.counter(request_id, requisition, a)));

    // The round may have been declared dead (stale recovery) while it ran: then its outcome stays
    // unknown and nothing here is recorded.
    const current = await this.store.getRequest(request_id);
    if (current?.state !== "quotes_requested") {
      console.error("authority: quote round finished after it was marked", current?.state ?? "missing");
      return;
    }

    const at = this.nowIso();
    const unknown = assessed.filter((a) => a.reply === "unknown");
    const compliant = assessed.filter((a) => a.compliant);
    compliant.sort((x, y) => x.final_total - y.final_total || x.payload!.delivery_by.localeCompare(y.payload!.delivery_by) || x.supplier.merchant_id.localeCompare(y.supplier.merchant_id));
    const best = compliant[0];

    const statements: D1PreparedStatementLike[] = [];
    for (const a of assessed) {
      statements.push(this.store.updateQuoteRequest(a.quote_request_id, a.reply === "quote" ? "received" : a.reply === "denied" ? "denied" : "outcome_unknown", at));
      if (a.jws !== null && a.quote_hash !== null) {
        statements.push(
          this.store.insertQuote({ quote_request_id: a.quote_request_id, requisition_id: requisition.requisition_id, merchant_id: a.supplier.merchant_id, quote_id: a.payload?.quote_id ?? null, quote_hash: a.quote_hash, jws: a.jws, revised_jws: a.revised_jws, revised_quote_hash: a.counter_applied ? a.final_hash : null, final_total_minor: a.payload ? a.final_total : null, currency: a.payload ? requisition.budget_cap.currency : null, compliant: a.compliant, reason_codes: [...new Set(a.codes)], received_at: at, identity_check: a.identity, agentfacts_jws: a.agentfacts_jws, payout_check: a.payout?.result ?? null }),
          ...(a.payout?.details ? [this.deps.payouts.insertRead(requisition.requisition_id, a.supplier.merchant_id, "award", a.payout.details, at)] : [])
        );
      }
    }

    // Enough compliant quotes depends on the award total; if suppliers we could not hear from might
    // have changed the picture, stop at outcome_unknown rather than decide on a partial round.
    const quotesNeeded = best ? quotesForTotal(best.final_total, this.deps.config) : 0;
    let finalState: RequestState;
    let next: Next;
    let decision: PolicyOutcome | null = null;
    let award: Record<string, unknown> | null = null;
    let card: StoredCard | null = null;
    let cash_like_item = false;

    if (!best || (unknown.length > 0 && compliant.length < quotesNeeded)) {
      if (unknown.length > 0) {
        finalState = "outcome_unknown";
        next = "requester";
        statements.push(this.store.updateRequestState(request_id, finalState, null, ["OUTCOME_UNKNOWN"], next, at), this.store.updateRequisitionState(requisition.requisition_id, "outcome_unknown"));
      } else {
        // Every supplier refused or sent an unusable quote: nothing to award; a new round may follow.
        finalState = "blocked";
        next = "requester";
        statements.push(this.store.updateRequestState(request_id, finalState, "BLOCK", ["QUOTES_INSUFFICIENT"], next, at), this.store.updateRequisitionState(requisition.requisition_id, "prechecked"));
      }
    } else {
      const payload = best.payload!;
      const vendor = best.vendor!;
      const demo_run = await this.store.demoRunOf(requisition.requisition_id);
      cash_like_item = hasCashLikeItem(requisition.items, best.final_lines);
      const rules = await this.evaluateEach(await this.store.categoriesOf(requisition), async (category) => {
        const ctx = await this.policyContext(requisition.org_id, demo_run, category, at, requisition.requisition_id, best.supplier.merchant_id);
        const price = await this.store.priceReference(category);
        const input: PolicyInput = {
          request_id,
          requisition_id: requisition.requisition_id,
          org_id: requisition.org_id,
          stage: "award",
          requester: requisition.requester,
          category,
          cash_like_item,
          amount: money(best.final_total, requisition.budget_cap.currency),
          payee: { merchant_id: best.supplier.merchant_id, verified_vendor: vendor.verified, agentfacts_valid: vendor.agentfacts_valid, ofac: vendor.ofac, payout_details_changed: vendor.payout_details_changed || best.payout!.result === "changed" },
          quotes: { required_count: 0, compliant_count: Math.min(compliant.length, 10), awarded_quote_hash: best.final_hash! },
          history: ctx.history,
          budget: ctx.budget,
          flags: { kill_switch_active: ctx.flags.kill_switch_active, solo_mode: ctx.flags.solo_mode, strict_owner: ctx.flags.strict_owner },
          policy_version: this.deps.config.policy_version,
          evaluated_at: at
        };
        // The only band is office furniture's, and it was drawn from chairs: a desk isn't held to it.
        const lines = best.final_lines.filter((l) => requisition.items.some((i) => i.line_id === l.requisition_line_id && isChair(i.description)));
        if (price && price.currency === requisition.budget_cap.currency && lines.length > 0) {
          const cur = price.currency;
          input.price_reference = { unit_amount: money(priceUnderTest(lines, price.band_low_minor, price.band_high_minor), cur), band_low: money(price.band_low_minor, cur), band_high: money(price.band_high_minor, cur) };
        }
        return input;
      });
      const awardCodes: ReasonCode[] = ["AWARD_BEST_COMPLIANT", ...(best.counter_applied ? (["NEGOTIATION_COUNTER_APPLIED"] as const) : [])];
      // J3 applies per quote (WS10 S15): a substitute or mismatch excludes that quote only, and adds
      // its J3 code as an explanation (it raises nothing). The awarded quote's own Jev answers reach
      // the request-level decision. So do a losing quote's unsure or missing J3 answers, but only
      // when the purchase needs that quote to reach its number of quotes. An unsure substitute or
      // mismatch always does: the quote stays out, but a person checks. The pre-check's Jev result
      // still counts.
      const doubts = compliant.filter((a) => a !== best).map((a) => a.answers.filter((j) => j.kind === "J3" && j.check.result === "fail"));
      const certain = 1 + doubts.filter((d) => d.length === 0).length;
      const relied = certain < quotesNeeded ? doubts.flat() : [];
      // Its answer itself isn't passed on: a substitute's own level would block the whole purchase.
      const unsureExclusion = assessed.some((a) => a.answers.some((j) => (j.label === "substitute" || j.label === "mismatch") && j.codes.includes("JEV_LOW_CONFIDENCE")));
      const excludedJ3 = [...new Set(assessed.filter((a) => a !== best && !a.compliant).flatMap((a) => a.codes.filter((c) => J3_EXCLUSION_CODES.has(c))))].sort();
      // Said about the purchase too, whichever quote it came with, so that an approver sees it. It raises nothing.
      const setAside: ReasonCode[] = assessed.some((a) => a.codes.includes("J5_INJECTION_QUARANTINED")) ? ["J5_INJECTION_QUARANTINED"] : [];
      decision = await applyJev(rules, [...best.answers, ...relied], { strictOwner, extraCodes: [...awardCodes, ...excludedJ3, ...setAside], precheck, unsureExclusion });
      ({ state: finalState, next } = stateFor(decision.outcome));
      const award_id = this.deps.ids.next("awd");
      const currency = requisition.budget_cap.currency;
      const negotiation: Record<string, unknown> = { rounds: best.rule ? 1 : 0, counter_applied: best.counter_applied, quoted_total: payload.totals.total, final_total: money(best.final_total, currency) };
      if (best.rule) negotiation.rule = best.rule;
      if (best.counter_applied) negotiation.revised_quote_hash = best.final_hash;
      award = {
        award_id,
        request_id,
        requisition_id: requisition.requisition_id,
        quote_id: payload.quote_id,
        quote_hash: best.final_hash,
        supplier: payload.supplier,
        lines: best.final_lines,
        total: money(best.final_total, currency),
        negotiation,
        reason_codes: awardCodes,
        considered: assessed
          .filter((a) => a.reply === "quote")
          .map((a) => ({
            // A quote that failed verification has no trusted quote_id: it is listed under our quote request ID.
            quote_id: a.payload?.quote_id ?? a.quote_request_id,
            merchant_id: a.supplier.merchant_id,
            total: money(a.payload ? a.final_total : 0, currency),
            compliant: a.compliant,
            reason_codes: [...new Set(a.codes)]
          })),
        policy_decision_digest: decision.decision_digest,
        awarded_at: at,
        contract_version: CONTRACT_VERSION,
        synthetic: true
      };
      const seq = await this.store.decisionCount(requisition.requisition_id);
      statements.push(
        this.store.insertAward(award_id, requisition.requisition_id, request_id, award, at),
        this.store.insertDecision(decision, seq),
        this.store.updateSpend(requisition.requisition_id, best.supplier.merchant_id, best.final_total, decision.outcome !== "BLOCK"),
        this.store.updateRequisitionState(requisition.requisition_id, finalState),
        this.store.updateRequestState(request_id, finalState, decision.outcome, decision.reason_codes, next, at)
      );
      const signed_jws = best.counter_applied ? best.revised_jws! : best.jws!;
      card = buildCard({
        card_id: this.deps.ids.next("apc"),
        request_id,
        award_id,
        signed: { supplier: payload.supplier, total: money(best.final_total, currency), lines: best.final_lines, quote_hash: best.final_hash!, signer_kid: signerKid(signed_jws), valid_until: best.valid_until! },
        decision,
        requester_id: requisition.requester.actor_id,
        note: noteFor(requisition),
        ...(best.payout!.result === "changed" ? { payout_change: changeOn(best.payout!, test === "payout_change") } : {}),
        created_ms: Date.parse(at)
      });
      if (card) statements.push(new ApprovalStore(this.store).insert(card, { requisition_id: requisition.requisition_id, scope, approved_action_digest: await cardDigest(card) }));
    }
    const payout_details_digest = best && award ? await payoutDigest(best.supplier.merchant_id, best.payout!.details!.account_ref) : undefined;
    const system = { actor_id: "svc_authority", role: "system" } as const;
    for (const a of assessed) {
      const subject: ReceiptDraft["subject"] = { requisition_id: requisition.requisition_id };
      if (a.payload) subject.quote_id = a.payload.quote_id;
      statements.push(this.receipt(scope, {
        receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
        request_id,
        event: a.reply === "unknown" ? "outcome_unknown" : "quote_received",
        actor: system,
        subject,
        ...(a.payload ? { amount: money(a.final_total, requisition.budget_cap.currency) } : {}),
        reason_codes: [...new Set(a.codes)],
        checks: a.checks,
        ...(a.vendor ? { sanctions_list: a.vendor.list } : {}),
        versions: this.versions(precheck),
        recorded_at: at
      }));
    }
    const allowed = award !== null && decision !== null && withinLimit(decision, award.total as Money);
    if (award && decision) {
      statements.push(this.receipt(scope, {
        receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
        request_id,
        event: "award_made",
        actor: system,
        subject: { requisition_id: requisition.requisition_id, award_id: award.award_id as Id, decision_id: decision.decision_id, quote_id: award.quote_id as Id },
        amount: award.total as Money,
        outcome: decision.outcome,
        reason_codes: decision.reason_codes,
        checks: [{ check: "award.best_compliant", result: "pass", reason_code: "AWARD_BEST_COMPLIANT" }, { check: "policy.award", result: decision.outcome === "BLOCK" ? "fail" : "pass" }, cashLikeCheck(cash_like_item), ...(allowed ? [WITHIN_LIMIT] : [])],
        ...(allowed ? { approved_action_digest: await awardDigest(award as unknown as AwardFacts) } : {}),
        ...(payout_details_digest ? { payout_details_digest } : {}),
        sanctions_list: best!.vendor!.list,
        versions: decision.versions,
        recorded_at: at
      }));
    }
    if (card && decision) {
      statements.push(await this.approvalRequested(scope, card, requisition.requisition_id, decision, at));
    }
    await this.store.db.batch(statements);
    await this.deps.receipts.flush(scope);
    if (card) await this.deps.onCard?.(card, scope);
    // A slow round leaves too little background time for a checkout: the next status read starts it instead.
    if (allowed && this.deps.now() - started < CHECKOUT_AFTER_ROUND_MS) await this.deps.onAllowed?.(requisition.requisition_id);
  }

  private async approvalRequested(scope: ReceiptScope, card: StoredCard, requisition_id: string, decision: PolicyOutcome, at: string): Promise<D1PreparedStatementLike> {
    const change = card.payout_change;
    return this.receipt(scope, {
      receipt_id: this.deps.ids.next("rcpt") as ReceiptId,
      request_id: card.request_id,
      event: "approval_requested",
      actor: { actor_id: "svc_authority", role: "system" },
      subject: { requisition_id, award_id: card.award_id, card_id: card.card_id, decision_id: decision.decision_id },
      amount: card.signed_fields.amount,
      outcome: decision.outcome,
      reason_codes: decision.reason_codes,
      checks: [{ check: "approval.card_from_signed_fields", result: "pass" }, ...(change ? [{ check: "payout.unchanged", result: "fail" as const, reason_code: "PAYEE_CHANGE_HOLD" as const }] : [])],
      ...(change ? { payout_details_digest: await payoutDigest(card.signed_fields.payee.merchant_id, change.now) } : {}),
      versions: decision.versions,
      recorded_at: at
    });
  }

  /**
   * The payout details changed after the award, found just before payment (checkout.ts). Nothing was
   * bought yet: the purchase goes back to waiting, now for the owner, with a new decision and a new
   * card for the same award. An approval given before doesn't count for it. Returns null when the
   * purchase now waits, or the decision when the rules no longer allow it at all.
   */
  async holdForPayout(requisition_id: string, expires_at: string, reading: PayoutReading): Promise<PolicyOutcome | null> {
    const requisition = (await this.store.getRequisition(requisition_id))!.requisition;
    const award = (await this.store.getAward(requisition_id)) as AwardFacts & { request_id: string };
    const before = (await this.store.latestDecision(requisition_id))!;
    const strictOwner = (await this.store.orgFlags(requisition.org_id))?.strict_owner ?? false;
    const scope = await this.scopeOf(requisition);
    const quote = await this.store.db.prepare("SELECT COALESCE(revised_jws, jws) AS jws FROM quotes WHERE requisition_id = ? AND merchant_id = ? AND compliant = 1").bind(requisition_id, award.supplier.merchant_id).first<{ jws: string }>();
    // The engine names a decision after its request, stage and second, which may all be those of the first.
    const rules = { ...(await this.evaluateAwarded(requisition_id, "award", { payout_changed: true })).outcome, decision_id: this.deps.ids.next("dec") };
    // What the outside check and the price check said about this purchase still counts.
    const decision = await applyJev(rules, [], { strictOwner, extraCodes: before.reason_codes.filter((c) => EXPLAINS.has(c) || c === "PRICE_UNREASONABLE"), precheck: before });
    if (decision.outcome === "BLOCK") return decision;
    const at = this.nowIso();
    const cards = new ApprovalStore(this.store);
    const card = buildCard({
      card_id: this.deps.ids.next("apc"),
      request_id: award.request_id,
      award_id: award.award_id,
      signed: { supplier: award.supplier, total: award.total, lines: award.lines, quote_hash: award.quote_hash, signer_kid: signerKid(quote!.jws), valid_until: expires_at },
      decision,
      requester_id: requisition.requester.actor_id,
      note: noteFor(requisition),
      payout_change: changeOn(reading, this.deps.demoTests === true && (await this.store.demoTest(requisition_id)) === "payout_change"),
      created_ms: Date.parse(at)
    })!;
    const seq = await this.store.decisionCount(requisition_id);
    const nth = (await cards.countFor(requisition_id)) + 1;
    const next = stateFor(decision.outcome).next;
    if ((await this.store.getRequest(award.request_id))?.state !== "checkout_pending") return null;
    await this.store.db.batch([
      this.deps.payouts.insertRead(requisition_id, award.supplier.merchant_id, "payment", reading.details!, at),
      this.store.insertDecision(decision, seq),
      cards.insert(card, { requisition_id, scope, approved_action_digest: await cardDigest(card), nth }),
      this.store.updateRequisitionState(requisition_id, "pending_approval"),
      this.store.updateRequestState(award.request_id, "pending_approval", decision.outcome, decision.reason_codes, next, at),
      await this.approvalRequested(scope, card, requisition_id, decision, at)
    ]);
    await this.deps.receipts.flush(scope);
    return null;
  }

  // ================================================================ reads

  /** The org a request belongs to: its own column, or (rows before migration 0002) its requisition's. */
  private async requestOrg(row: RequestRow): Promise<string | null> {
    if (row.org_id !== null) return row.org_id;
    if (!row.requisition_id) return null;
    return (await this.store.getRequisition(row.requisition_id))?.requisition.org_id ?? null;
  }

  /**
   * GET /api/requests/{id}/status. Any persona of the request's org may read it (the design names
   * no narrower role). Another org's request answers exactly like an unknown ID (200, known false:
   * the OpenAPI operation has no 403/404), so IDs can't be probed across orgs.
   */
  async getStatus(persona: Persona, request_id: string): Promise<RequestStatus> {
    if (!REQUEST_ID_PATTERN.test(request_id)) {
      throw new ProblemError("invalidRequest", { detail: "request_id must be a UUID v4" });
    }
    let row = await this.store.getRequest(request_id);
    const confirmed = row ? null : await this.store.goodsReceipt({ request_id });
    if (confirmed && confirmed.org_id === persona.org_id) {
      return { request_id, known: true, receipt_id: confirmed.receipt_id as ReceiptId, action: confirmed.ack.action, state: "goods_received", requisition_id: confirmed.requisition_id, next: "none", updated_at: confirmed.received_at };
    }
    if (!row || (await this.requestOrg(row)) !== persona.org_id) {
      return { request_id, known: false, state: "not_found", updated_at: this.nowIso() };
    }
    if (row.state === "quotes_requested" && row.requisition_id && this.deps.now() - Date.parse(row.updated_at) > (this.deps.quoteRoundStaleMs ?? DEFAULT_QUOTE_ROUND_STALE_MS)) {
      row = (await this.expireStaleRound(row)) ?? row;
    }
    if (await this.deps.recoverCheckout?.(row)) row = (await this.store.getRequest(request_id)) ?? row;
    if (row.state === "pending_approval" && row.requisition_id) {
      const cards = new ApprovalStore(this.store);
      const card = await cards.forRequisition(row.requisition_id, this.deps.now());
      if (card?.status === "expired") {
        await cards.recordExpiry(card, this.deps.now());
        row = (await this.store.getRequest(request_id)) ?? row;
      }
    }
    const status: RequestStatus = { request_id, known: true, receipt_id: row.receipt_id as ReceiptId, action: row.action, state: row.state, updated_at: row.updated_at };
    if (row.requisition_id) status.requisition_id = row.requisition_id;
    if (row.outcome) status.outcome = row.outcome;
    if (row.reason_codes.length > 0) status.reason_codes = row.reason_codes;
    if (row.next) status.next = row.next;
    // The stored state stays "paid" (goods.ts), so that nothing that reads a paid purchase changes.
    const goods = row.state === "paid" && row.requisition_id ? await this.store.goodsReceipt({ requisition_id: row.requisition_id }) : null;
    if (goods) return { ...status, state: "goods_received", next: "none", updated_at: goods.received_at };
    return status;
  }

  /** Stale-round recovery (see quoteRoundStaleMs). Returns the updated row. */
  private async expireStaleRound(row: RequestRow): Promise<RequestRow | null> {
    const at = this.nowIso();
    const scope: ReceiptScope = { org_id: row.org_id ?? this.deps.config.org_id, demo_run: await this.store.demoRunOf(row.requisition_id!) };
    // Queued first, while the round still reads quotes_requested, so only the call that makes the move records it.
    const receipt = this.receipt(
      scope,
      { receipt_id: this.deps.ids.next("rcpt") as ReceiptId, request_id: row.request_id, event: "outcome_unknown", actor: { actor_id: "svc_authority", role: "system" }, subject: { requisition_id: row.requisition_id! }, reason_codes: ["OUTCOME_UNKNOWN"], checks: [{ check: "quote.round_stale", result: "fail", reason_code: "OUTCOME_UNKNOWN" }], versions: this.versions(), recorded_at: at },
      { select: "SELECT 1 FROM requests WHERE request_id = ? AND state = 'quotes_requested'", values: [row.request_id] }
    );
    await this.store.db.batch([receipt, ...this.store.expireQuoteRound(row.request_id, row.requisition_id!, at)]);
    await this.deps.receipts.flush(scope);
    return this.store.getRequest(row.request_id);
  }

  /** GET /api/requests/{id}/purchase: the purchase in words, for people (purchase-summary.ts). */
  getPurchase(persona: Persona, request_id: string): Promise<PurchaseSummary> {
    return purchaseSummary(this.store, this.deps.receipts, persona, request_id);
  }

  /**
   * GET /api/requisitions/{id}/decision. Any persona of the requisition's org may read it (the
   * design names no narrower role); another org's or another demo run's requisition is 404, like an
   * unknown one.
   */
  async getDecision(persona: Persona, requisition_id: string): Promise<PolicyOutcome> {
    const found = ID_PATTERN.test(requisition_id) ? await this.store.getRequisition(requisition_id) : null;
    const sameRun = found !== null && (await this.store.demoRunOf(requisition_id)) === demoRun(persona);
    const decision = found && sameRun && found.requisition.org_id === persona.org_id ? await this.store.latestDecision(requisition_id) : null;
    if (!decision) {
      throw new ProblemError("notFound", { detail: "No decision for that requisition." });
    }
    return decision;
  }

  /**
   * Policy dry run for MCP `check_purchase_authority` (WS8): the pre-check rules on a proposed
   * amount and category for the caller's org and demo run, exactly as createRequisition would run
   * them, but read-only: it creates no requisition, request, decision, spend record or receipt, and
   * asks no Jev question (no model call). Jev can only raise, so a real decision is the same or
   * stricter (it sees no items, so a gift card, which always needs the owner, is only found by a real
   * request), except that an approval which ran out but isn't recorded as expired yet still counts
   * as spend here. `merchant_id`, when given, must be in the vendor registry; its checks then apply.
   */
  async dryRunPolicy(persona: Persona, proposal: { amount: Money; category: Category; merchant_id?: string; requester_role?: "requester" | "manager" | "owner" | "solo_owner" }): Promise<PolicyOutcome> {
    if (persona.org_id !== this.deps.config.org_id) {
      throw new ProblemError("notFound", { detail: "No spending policy for this persona's organisation." });
    }
    if (proposal.amount.currency !== this.deps.config.currency) {
      throw new ProblemError("policyInputRejected", { detail: `Only ${this.deps.config.currency} is supported on this site.` });
    }
    const evaluated_at = this.nowIso();
    const org_id = this.deps.config.org_id;
    let payee: PolicyInput["payee"];
    if (proposal.merchant_id !== undefined) {
      const vendor = await this.payee(proposal.merchant_id);
      if (!vendor) {
        throw new ProblemError("notFound", { detail: `${proposal.merchant_id} is not in the vendor registry.` });
      }
      payee = { merchant_id: vendor.merchant_id, verified_vendor: vendor.verified, agentfacts_valid: vendor.agentfacts_valid, ofac: vendor.ofac, payout_details_changed: vendor.payout_details_changed };
    }
    const ctx = await this.policyContext(org_id, demoRun(persona), proposal.category, evaluated_at, null, proposal.merchant_id, true);
    const role = proposal.requester_role ?? (REQUESTER_ROLES.has(persona.role) ? persona.role : "requester");
    const input = this.precheckInput({ request_id: DRY_RUN_REQUEST_ID, requisition_id: DRY_RUN_REQUISITION_ID, org_id, requester: { actor_id: persona.actor_id, role }, category: proposal.category, cash_like_item: false, amount: proposal.amount, ctx, evaluated_at, payee });
    try {
      return await this.deps.engine.evaluate(input);
    } catch (error) {
      if (error instanceof PolicyInputError) {
        throw new ProblemError("policyInputRejected", { detail: error.message });
      }
      throw error;
    }
  }

  /**
   * "Reset demo" (design §1 guided demo): the caller's demo run stops counting as spend history or
   * budget use, so the next run starts clean. Other runs (other visitors) and the policy, including
   * its 14-day window, are untouched. Returns the number of records deactivated.
   * TODO(WS7 Day 6, contract proposal): no reset route exists in the frozen OpenAPI yet; the persona
   * switch should call this and then issue a session with a fresh `run` claim.
   */
  async resetDemo(persona: Persona): Promise<number> {
    if (persona.org_id !== this.deps.config.org_id || !REQUESTER_ROLES.has(persona.role)) {
      throw new ProblemError("roleNotAllowed", { detail: `${persona.role} cannot reset the demo` });
    }
    const [result] = await this.store.db.batch([this.store.deactivateDemoRun(persona.org_id, demoRun(persona))]);
    return (result as { meta?: { changes?: number } })?.meta?.changes ?? 0;
  }

  /**
   * Separation of duties at approval (requester ≠ approver ≠ receiver), evaluated by policy-guard's
   * Cedar rules on the awarded total. Read-only: it records nothing. Approvals.decide calls it
   * with the approver from the session.
   */
  async evaluateApproval(requisition_id: string, approver: Party, receiver?: Party, payout_confirmed = false): Promise<PolicyOutcome> {
    return (await this.checkApproval(requisition_id, approver, receiver, payout_confirmed)).outcome;
  }

  /** What the sanctions list says about a chosen supplier now, asked again right before it is paid. One that is no longer registered can't be cleared. */
  async screenSupplier(supplier: Pick<Supplier, "merchant_id" | "name">): Promise<Screening> {
    const vendor = await this.payee(supplier.merchant_id, supplier.name);
    return vendor ? { result: vendor.ofac, list: vendor.list } : { result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } };
  }

  /** The same, with what the sanctions list said, for the approval's receipt. */
  async checkApproval(requisition_id: string, approver: Party, receiver?: Party, payout_confirmed = false): Promise<{ outcome: PolicyOutcome; sanctions?: Screening }> {
    return this.evaluateAwarded(requisition_id, "approval", { approver, payout_confirmed, ...(receiver ? { receiver } : {}) });
  }

  /**
   * The award's rules again, just before a purchase nobody approved is paid. Two small purchases
   * awarded at the same moment each see the other here, so a split can't slip through between them.
   * Read-only.
   */
  async evaluateAllowance(requisition_id: string): Promise<PolicyOutcome> {
    return (await this.evaluateAwarded(requisition_id, "award", {})).outcome;
  }

  private async evaluateAwarded(requisition_id: string, stage: "award" | "approval", { payout_changed, payout_confirmed, ...parties }: { approver?: Party; receiver?: Party; payout_changed?: boolean; payout_confirmed?: boolean }): Promise<{ outcome: PolicyOutcome; sanctions?: Screening }> {
    const found = await this.store.getRequisition(requisition_id);
    const award = (await this.store.getAward(requisition_id)) as { request_id: string; total: Money; quote_hash: string; supplier: Supplier; lines: QuoteLine[] } | null;
    if (!found || !award) {
      throw new ProblemError("notFound", { detail: "No awarded requisition with that ID." });
    }
    const requisition = found.requisition;
    const at = this.nowIso();
    const vendor = await this.payee(award.supplier.merchant_id, award.supplier.name);
    const demo_run = await this.store.demoRunOf(requisition_id);
    const changed = payout_changed ?? (await this.deps.payouts.changed({ org_id: requisition.org_id, demo_run }, requisition_id, award.supplier.merchant_id));
    const compliantCount = await this.store.compliantQuoteCount(requisition_id);
    const outcome = await this.evaluateEach(await this.store.categoriesOf(requisition), async (category) => {
      const ctx = await this.policyContext(requisition.org_id, demo_run, category, at, requisition_id, award.supplier.merchant_id);
      const input: PolicyInput = {
        request_id: award.request_id,
        requisition_id,
        org_id: requisition.org_id,
        stage,
        requester: requisition.requester,
        ...parties,
        category,
        cash_like_item: hasCashLikeItem(requisition.items, award.lines),
        amount: award.total,
        payee: { merchant_id: award.supplier.merchant_id, verified_vendor: vendor?.verified ?? false, agentfacts_valid: vendor?.agentfacts_valid ?? false, ofac: vendor?.ofac ?? "match", payout_details_changed: (vendor?.payout_details_changed ?? false) || changed, ...(payout_confirmed ? { payout_change_confirmed_out_of_band: true } : {}) },
        quotes: { required_count: 0, compliant_count: Math.min(10, compliantCount), awarded_quote_hash: award.quote_hash },
        history: ctx.history,
        budget: ctx.budget,
        flags: { kill_switch_active: ctx.flags.kill_switch_active, solo_mode: ctx.flags.solo_mode, strict_owner: ctx.flags.strict_owner },
        policy_version: this.deps.config.policy_version,
        evaluated_at: at
      };
      return input;
    });
    return { outcome, ...(vendor ? { sanctions: { result: vendor.ofac, list: vendor.list } } : {}) };
  }
}
