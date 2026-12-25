/**
 * Kill switch (design §4 "Money controls"): GET/POST /api/kill-switch (contracts
 * schemas/kill-switch.json, OpenAPI setKillSwitch). Engaging, in one D1 transaction, sets the org's
 * kill_switch_active flag (the webhook and policy read it) and revokes every open mandate; from that
 * commit on, every authorization is declined. Then it freezes every still-active Issuing card at
 * Stripe (status inactive) in parallel, each call bounded, and records elapsed_ms (target < 5 s).
 * A card Stripe failed to freeze is still declined by the webhook; frozen_cards counts only the
 * confirmed freezes, each card's stripe_status changes only on a confirmed freeze, and the receipt
 * records one kill_switch.card_frozen check per card plus kill_switch.cards_frozen, which is "pass"
 * only if every card was frozen ("fail" if any was not or no Stripe client is configured, "skipped"
 * if there was nothing to freeze). Replaying an engage while it is still on retries the freezes.
 * Release clears the flag only: revoked mandates and frozen cards stay so.
 *
 * Scope (PR #33 review): a judge-mode session always carries a demo run (`run` claim), and its
 * switch is that run's own: engage, release and state touch only the run's switch and the run's
 * cards, so one visitor can never stop another visitor's sandbox, and "Reset demo" (a fresh run)
 * starts clear. Only a session with no run (never minted by the judge-mode persona switch) works the
 * org-wide switch, which every run obeys.
 *
 * Simulated card network (CARD_NETWORK_MODE = "simulated"): the same steps run; the freeze is a
 * recorded simulated step (SimulatedCardIssuer sets the synthetic card record inactive with
 * frozen_at; no Stripe call), and the receipt carries card_network "simulated" with its label
 * "Simulated card network". With no mode set, mandates are still revoked and nothing is frozen
 * (fail closed: kill_switch.cards_frozen is "fail" when there was a card to freeze). A card still
 * active on the other network (minted before a mode change) can't be frozen from here and counts
 * as not frozen, so cards_frozen is "fail" until it is frozen there. Both rules apply within the
 * switch's scope: a run's switch freezes (or counts as stranded) only that run's cards.
 *
 * Owner only (owner, solo_owner). Passkey step-up is a seam (StepUpVerifier) until Day 11: see
 * PendingStepUpVerifier for what is accepted meanwhile.
 */
import type { KillSwitchRequest, KillSwitchState, ReceiptId, VersionTuple, WriteAck } from "@spendwrit/contracts";
import { jcs } from "@spendwrit/policy-guard";
import { isUniqueViolation } from "../../src/d1.js";
import { ProblemError } from "../../src/http.js";
import type { IdSource } from "../../src/ids.js";
import { sha256b64uOf } from "../../src/quotes.js";
import type { ReceiptLog } from "../../src/receipts.js";
import type { Persona } from "../../src/session.js";
import { DEFAULT_DEMO_RUN, type RequestRow, type Store } from "../../src/store.js";
import { cardNetworkOf, networkMarker, type CardNetworkMode } from "./network.js";
import type { KillScope, PaymentsStore } from "./store.js";
import type { StripeIssuingClient } from "./stripe.js";

export interface StepUpVerifier {
  verify(persona: Persona, action: KillSwitchRequest["action"], stepUp: KillSwitchRequest["step_up"]): Promise<boolean>;
}

/** The switch a session works: its own demo run's, or org-wide for a session with no run. */
export function killScopeOf(persona: Persona): KillScope {
  return persona.demo_run ?? null;
}

/**
 * Until passkey step-up lands (build plan Day 11): engaging only lowers what can be spent, so a
 * well-formed step_up from an owner session is accepted. Releasing the org-wide switch raises it
 * again for everyone, so it is refused (403 STEP_UP_PASSKEY_REQUIRED) until assertions are really
 * verified. Releasing a demo run's own switch only reopens that visitor's own sandbox run (its
 * revoked mandates stay revoked), so it is accepted like engage.
 */
export const PendingStepUpVerifier: StepUpVerifier = {
  async verify(persona, action) {
    return action === "engage" || killScopeOf(persona) !== null;
  }
};

export interface KillSwitchDeps {
  payments: PaymentsStore;
  core: Store;
  /**
   * The card network's issuer (Stripe Issuing, or the SimulatedCardIssuer in simulated mode). Null
   * where none is configured: mandates are still revoked, nothing is frozen.
   */
  stripe: StripeIssuingClient | null;
  /** CARD_NETWORK_MODE (null: none set). Recorded on the receipt. */
  network: CardNetworkMode | null;
  now: () => number;
  ids: IdSource;
  receipts: ReceiptLog;
  versions: VersionTuple;
  stepUp: StepUpVerifier;
  /** Per-card freeze bound. Default 3000 ms (the whole drill must finish in < 5 s). */
  freezeTimeoutMs?: number;
}

interface FreezeResult {
  /** One entry per card that needed freezing: true when Stripe confirmed it. */
  outcomes: boolean[];
  frozen: number;
}

type CheckResult = "pass" | "fail" | "skipped";

function freezeCheck(result: FreezeResult): CheckResult {
  if (result.outcomes.length === 0) return "skipped";
  return result.frozen === result.outcomes.length ? "pass" : "fail";
}

const OWNER_ROLES = new Set(["owner", "solo_owner"]);

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Hand-written check of kill-switch.json#/$defs/request (additionalProperties false throughout). */
export function parseKillSwitchRequest(value: unknown): KillSwitchRequest | null {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
  if (!isObj(value) || !only(value, ["action", "step_up", "drill"])) return null;
  if (value.action !== "engage" && value.action !== "release") return null;
  if (value.drill !== undefined && typeof value.drill !== "boolean") return null;
  const s = value.step_up;
  if (!isObj(s) || !only(s, ["method", "credential_id", "challenge_id", "assertion"])) return null;
  if (s.method !== "webauthn_passkey") return null;
  if (typeof s.credential_id !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(s.credential_id)) return null;
  if (typeof s.challenge_id !== "string" || !/^[a-z]{2,8}_[A-Za-z0-9_-]{4,64}$/.test(s.challenge_id)) return null;
  const a = s.assertion;
  if (!isObj(a) || !only(a, ["client_data_json", "authenticator_data", "signature"])) return null;
  for (const k of ["client_data_json", "authenticator_data", "signature"]) {
    if (typeof a[k] !== "string" || !/^[A-Za-z0-9_-]+$/.test(a[k] as string)) return null;
  }
  return value as unknown as KillSwitchRequest;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class KillSwitch {
  constructor(private readonly deps: KillSwitchDeps) {}

  /**
   * The switch that applies to the caller: the org-wide one while it is engaged, otherwise the
   * caller's run's own (inactive until that run engages it).
   */
  async state(persona: Persona): Promise<KillSwitchState> {
    const org = await this.deps.payments.killSwitch(persona.org_id);
    if (!org) throw new ProblemError("notFound");
    const run = killScopeOf(persona);
    if (run === null || org.active) return org;
    return (await this.deps.payments.killSwitch(persona.org_id, run)) ?? { active: false, changed_at: org.changed_at, changed_by: org.changed_by, frozen_cards: 0, revoked_mandates: 0, elapsed_ms: 0 };
  }

  async set(persona: Persona, request_id: string, body: unknown): Promise<{ status: 200 | 201; ack: WriteAck }> {
    if (!OWNER_ROLES.has(persona.role)) {
      throw new ProblemError("roleNotAllowed", { request_id, detail: "Only the owner can engage or release the kill switch." });
    }
    const parsed = parseKillSwitchRequest(body);
    if (!parsed) throw new ProblemError("invalidRequest", { request_id, detail: "body does not match kill-switch.json#/$defs/request" });
    const hash = await sha256b64uOf(jcs({ action: "kill_switch", value: parsed }));
    const existing = await this.deps.core.getRequest(request_id);
    if (existing) return this.replay(persona, existing, hash, parsed.action);
    if (!(await this.deps.stepUp.verify(persona, parsed.action, parsed.step_up))) {
      throw new ProblemError("roleNotAllowed", { request_id, detail: "Passkey step-up is required for this kill switch change.", reason_code: "STEP_UP_PASSKEY_REQUIRED" });
    }

    const startMs = this.deps.now();
    const at = iso(startMs);
    const receipt_id = this.deps.ids.next("rcpt") as ReceiptId;
    // request-status has no "released" state yet (docs/CONTRACT_CHANGES.md P-WS5-4): a release is acked as "received".
    const ack: WriteAck = { request_id, receipt_id, action: "kill_switch", state: parsed.action === "engage" ? "frozen" : "received", accepted_at: at, replayed: false };
    const row: Omit<RequestRow, "updated_at"> = { request_id, action: "kill_switch", org_id: persona.org_id, body_hash: hash, actor_id: persona.actor_id, requisition_id: null, receipt_id, state: ack.state, outcome: null, reason_codes: parsed.action === "engage" ? ["KILL_SWITCH_ACTIVE"] : [], next: "none", ack, created_at: at };
    const insert = this.deps.core.insertRequest(row);

    const scope = killScopeOf(persona);
    let revoked = 0;
    let freeze: FreezeResult = { outcomes: [], frozen: 0 };
    try {
      if (parsed.action === "engage") {
        revoked = (await this.deps.payments.engage(persona.org_id, persona.actor_id, at, [insert], scope)).revoked;
        freeze = await this.freezeAll(persona.org_id, scope);
      } else {
        await this.deps.payments.release(persona.org_id, persona.actor_id, at, [insert], scope);
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raced = await this.deps.core.getRequest(request_id);
        if (raced) return this.replay(persona, raced, hash, parsed.action);
      }
      throw error;
    }
    const elapsed_ms = Math.max(0, this.deps.now() - startMs);
    await this.deps.payments.recordKillSwitchResult(persona.org_id, freeze.frozen, revoked, elapsed_ms, receipt_id, scope);
    try {
      await this.deps.receipts.append({ org_id: persona.org_id, demo_run: scope ?? DEFAULT_DEMO_RUN }, {
        receipt_id,
        request_id,
        event: "kill_switch_changed",
        actor: { actor_id: persona.actor_id, role: persona.role },
        // contracts 1.0.0 have no kill-switch subject; the change is recorded as the owner's decision (docs/CONTRACT_CHANGES.md P-WS5-2).
        subject: { decision_id: this.deps.ids.next("ksw") },
        reason_codes: parsed.action === "engage" ? ["KILL_SWITCH_ACTIVE"] : [],
        checks: [
          { check: "kill_switch.step_up", result: "pass" },
          { check: "kill_switch.mandates_revoked", result: "pass" },
          ...freeze.outcomes.map((ok) => ({ check: "kill_switch.card_frozen", result: (ok ? "pass" : "fail") as CheckResult })),
          { check: "kill_switch.cards_frozen", result: parsed.action === "release" ? "skipped" : freezeCheck(freeze) }
        ],
        ...networkMarker(this.deps.network),
        versions: this.deps.versions,
        recorded_at: at,
        synthetic: true
      });
    } catch (error) {
      console.error("payments: receipt append failed", "kill_switch_changed", (error as Error).message);
    }
    return { status: 201, ack };
  }

  /**
   * Freeze every card still active at Stripe in scope (the org's, or one run's), in parallel; returns
   * each card's outcome. With no Stripe client every card counts as not frozen (fail closed: the
   * receipt says "fail").
   */
  private async freezeAll(org_id: string, scope: KillScope): Promise<FreezeResult> {
    const all = await this.deps.payments.activeStripeCards(org_id, scope);
    const network = this.deps.network === null ? null : cardNetworkOf(this.deps.network);
    const cards = network === null ? all : await this.deps.payments.activeStripeCards(org_id, scope, network);
    // Cards in scope still active on the other network (minted before a CARD_NETWORK_MODE change)
    // can't be frozen from here: each counts as not frozen, so kill_switch.cards_frozen reads "fail".
    const stranded = all.length - cards.length;
    if (stranded > 0) console.error("payments: kill switch cannot freeze cards minted on the other card network (the webhook declines them; freeze them there by hand)", stranded);
    const strandedOutcomes: boolean[] = Array.from({ length: stranded }, () => false);
    const stripe = this.deps.stripe;
    if (!stripe) {
      if (cards.length > 0) console.error("payments: kill switch has no card network client (CARD_NETWORK_MODE unset?); no card was frozen (the webhook still declines them)", cards.length);
      return { outcomes: [...cards.map(() => false), ...strandedOutcomes], frozen: 0 };
    }
    const timeout = this.deps.freezeTimeoutMs ?? 3000;
    const results = await Promise.allSettled(
      cards.map(async (card_ref) => {
        const card = await withTimeout(stripe.setCardStatus(card_ref, "inactive"), timeout);
        await this.deps.payments.setStripeStatus(card_ref, card.status, iso(this.deps.now()));
      })
    );
    const outcomes = [...results.map((r) => r.status === "fulfilled"), ...strandedOutcomes];
    const frozen = outcomes.filter(Boolean).length;
    if (frozen < outcomes.length) console.error("payments: kill switch could not freeze some cards at Stripe (the webhook still declines them)", outcomes.length - frozen);
    return { outcomes, frozen };
  }

  private async replay(persona: Persona, existing: RequestRow, hash: string, action: KillSwitchRequest["action"]): Promise<{ status: 200; ack: WriteAck }> {
    const sameCaller = existing.actor_id === persona.actor_id && (existing.org_id === null || existing.org_id === persona.org_id);
    if (!sameCaller || existing.action !== "kill_switch" || existing.body_hash !== hash) {
      throw new ProblemError("idempotencyKeyReused", { request_id: existing.request_id, detail: "Use a new request ID for a different request; to learn what happened to this one, read its status." });
    }
    // A replayed engage retries any freeze that failed, while the switch is still on.
    const scope = killScopeOf(persona);
    if (action === "engage" && (await this.deps.payments.killSwitchActive(persona.org_id, scope))) {
      const retry = await this.freezeAll(persona.org_id, scope);
      if (retry.frozen > 0) await this.deps.payments.addFrozenCards(persona.org_id, retry.frozen, scope);
    }
    return { status: 200, ack: { ...existing.ack, replayed: true } };
  }
}
