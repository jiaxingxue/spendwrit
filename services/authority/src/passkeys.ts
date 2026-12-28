/**
 * The owner's passkey (design 2.3 step 6; contracts openapi/authority.yaml getStepUpChallenge,
 * startPasskeyRegistration, PasskeyRegistration). An approval that needs one is given only by a device
 * registered in the same demo run, answering a question made for exactly that approval.
 *
 *   - The question (the challenge) is a hash over fresh random bytes and the digest of what is approved:
 *     supplier, amount, items, quote and decision. The device's signature therefore covers them.
 *     If any of them were different, the answer would not match.
 *   - A question is good for one approval of one card, for five minutes, by the owner who asked it.
 *     The decision and the use of the question are written in one transaction.
 *   - It decides nothing by itself: approvals.ts first runs every rule, and never comes here for a
 *     purchase that is blocked.
 *   - A visitor registers their own device for their own run. That shows the step. It doesn't prove who
 *     the visitor is, and the page says so.
 */
import type { PasskeyStepUp } from "@spendwrit/contracts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import { isUniqueViolation } from "./d1.js";
import { ProblemError } from "./http.js";
import { base64url, ID_PATTERN, type IdSource } from "./ids.js";
import { sha256b64uOf } from "./quotes.js";
import type { Persona } from "./session.js";
import { DEFAULT_DEMO_RUN } from "./store.js";
import { validatePasskeyRegistration } from "./validate.js";
import { PASSKEY_ALGS, PasskeyError, rpId, verifyAssertion, verifyRegistration, type PasskeyAlg, type Site } from "./webauthn.js";

export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Devices one owner may register in one run. */
export const MAX_PASSKEYS = 5;
/** So that this signature can't stand for any other. */
const APPROVAL_DOMAIN = "spendwrit/passkey_approval/v1";
/**
 * The same for every visitor, on purpose: it names the fictional owner, not a person, and a device
 * that registers again replaces its old demo passkey instead of keeping both.
 */
const DEMO_USER = { id: base64url(new TextEncoder().encode("spendwrit-demo-owner")), name: "SpendWrit demo owner (synthetic)" };

export interface PasskeysDeps {
  db: D1DatabaseLike;
  ids: IdSource;
  now: () => number;
  /** The site the visitor is on: on a preview, the PR's own address. */
  site: Site;
}

/** contracts StepUpChallenge. */
export interface StepUpChallenge {
  challenge_id: string;
  challenge: string;
  rp_id: string;
  timeout_ms: number;
  /** Always false: there is no stand-in device. */
  demo_authenticator: false;
  /** The devices registered in this run. Empty: register one first. */
  credential_ids: string[];
}

export interface RegistrationChallenge {
  challenge_id: string;
  challenge: string;
  rp_id: string;
  rp_name: string;
  user: { id: string; name: string };
  algorithms: readonly PasskeyAlg[];
  timeout_ms: number;
  exclude_credential_ids: string[];
}

/** A checked answer: what to write in the decision's own transaction. */
export interface PasskeyUse {
  statements: (request_id: string, at: string) => D1PreparedStatementLike[];
}

interface ChallengeRow {
  challenge_id: string;
  purpose: "register" | "approve";
  card_id: string | null;
  approved_action_digest: string | null;
  challenge: string;
  expires_at: string;
}
interface PasskeyRow {
  credential_id: string;
  public_key: string;
  alg: PasskeyAlg;
  sign_count: number;
}

const refuse = (detail: string, request_id?: string) => new ProblemError("stepUpRequired", { detail, ...(request_id ? { request_id } : {}) });

export class Passkeys {
  constructor(private readonly deps: PasskeysDeps) {}

  #who(persona: Persona): [string, string, string] {
    return [persona.org_id, persona.demo_run ?? DEFAULT_DEMO_RUN, persona.actor_id];
  }

  #owner(persona: Persona): void {
    if (persona.role !== "owner") throw new ProblemError("roleNotAllowed", { detail: "Only the owner uses a passkey." });
  }

  async #ids(persona: Persona): Promise<string[]> {
    const { results } = await this.deps.db.prepare("SELECT credential_id FROM passkeys WHERE org_id = ? AND demo_run = ? AND actor_id = ? ORDER BY registered_at, credential_id").bind(...this.#who(persona)).all<{ credential_id: string }>();
    return results.map((r) => r.credential_id);
  }

  async #ask(persona: Persona, purpose: ChallengeRow["purpose"], challenge: string, card: { card_id: string; digest: string } | null) {
    const challenge_id = this.deps.ids.next("chl");
    const who = this.#who(persona);
    const at = this.deps.now();
    await this.deps.db.batch([
      // Questions nobody answered in time are not kept. Used ones are.
      this.deps.db
        .prepare("DELETE FROM passkey_challenges WHERE org_id = ? AND demo_run = ? AND actor_id = ? AND expires_at <= ? AND challenge_id NOT IN (SELECT challenge_id FROM passkeys) AND challenge_id NOT IN (SELECT challenge_id FROM passkey_approvals)")
        .bind(...who, new Date(at).toISOString()),
      this.deps.db
        .prepare("INSERT INTO passkey_challenges (challenge_id, purpose, org_id, demo_run, actor_id, card_id, approved_action_digest, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(challenge_id, purpose, ...who, card?.card_id ?? null, card?.digest ?? null, challenge, new Date(at + CHALLENGE_TTL_MS).toISOString())
    ]);
    return { challenge_id, challenge, rp_id: rpId(this.deps.site), timeout_ms: CHALLENGE_TTL_MS };
  }

  /** The question, if this owner asked it in this run, for this purpose, and it is still open. */
  async #asked(persona: Persona, challenge_id: string, purpose: ChallengeRow["purpose"], request_id?: string): Promise<ChallengeRow> {
    const row = ID_PATTERN.test(challenge_id)
      ? await this.deps.db.prepare("SELECT * FROM passkey_challenges WHERE challenge_id = ? AND org_id = ? AND demo_run = ? AND actor_id = ? AND purpose = ?").bind(challenge_id, ...this.#who(persona), purpose).first<ChallengeRow>()
      : null;
    if (!row) throw refuse("This passkey answer belongs to no open question. Start again.", request_id);
    if (Date.parse(row.expires_at) <= this.deps.now()) throw refuse("The passkey step took too long. Start again.", request_id);
    return row;
  }

  async startRegistration(persona: Persona): Promise<RegistrationChallenge> {
    this.#owner(persona);
    const known = await this.#ids(persona);
    if (known.length >= MAX_PASSKEYS) throw new ProblemError("passkeyNotRegistered", { detail: `This demo run already has ${MAX_PASSKEYS} passkeys. Use one of them.` });
    const asked = await this.#ask(persona, "register", base64url(crypto.getRandomValues(new Uint8Array(32))), null);
    return { ...asked, rp_name: "SpendWrit demo", user: DEMO_USER, algorithms: PASSKEY_ALGS, exclude_credential_ids: known };
  }

  async register(persona: Persona, raw: unknown): Promise<{ credential_id: string; registered_at: string }> {
    this.#owner(persona);
    const parsed = validatePasskeyRegistration(raw);
    if (!parsed.ok) throw new ProblemError("invalidRequest", { detail: parsed.detail });
    const { challenge_id, ...answer } = parsed.value;
    const asked = await this.#asked(persona, challenge_id, "register");
    const { sign_count } = await verifyRegistration(answer, asked.challenge, this.deps.site).catch((error: unknown) => {
      if (error instanceof PasskeyError) throw new ProblemError("passkeyNotRegistered", { detail: error.message });
      throw error;
    });
    const registered_at = new Date(this.deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const who = this.#who(persona);
    try {
      // The limit is checked again as the row is written.
      const result = (await this.deps.db
        .prepare("INSERT INTO passkeys (org_id, demo_run, actor_id, credential_id, public_key, alg, sign_count, challenge_id, registered_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM passkeys WHERE org_id = ? AND demo_run = ? AND actor_id = ?) < ?")
        .bind(...who, answer.credential_id, answer.public_key, answer.alg, sign_count, challenge_id, registered_at, ...who, MAX_PASSKEYS)
        .run()) as { meta?: { changes?: number } };
      if (!result.meta?.changes) throw new ProblemError("passkeyNotRegistered", { detail: `This demo run already has ${MAX_PASSKEYS} passkeys. Use one of them.` });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      throw new ProblemError("passkeyNotRegistered", { detail: "This passkey was already registered. Nothing was changed." });
    }
    return { credential_id: answer.credential_id, registered_at };
  }

  /** A question for one card. `digest` is what the card approves, recomputed by the caller. */
  async challenge(persona: Persona, card_id: string, digest: string): Promise<StepUpChallenge> {
    this.#owner(persona);
    const random = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const asked = await this.#ask(persona, "approve", await sha256b64uOf(JSON.stringify([APPROVAL_DOMAIN, random, card_id, digest])), { card_id, digest });
    return { ...asked, demo_authenticator: false, credential_ids: await this.#ids(persona) };
  }

  /** Refuses unless this is a registered device's answer for exactly this card and digest. */
  async verify(persona: Persona, card_id: string, digest: string, stepUp: PasskeyStepUp | undefined, request_id: string): Promise<PasskeyUse> {
    if (!stepUp) throw refuse("This approval needs the owner's passkey.", request_id);
    this.#owner(persona);
    const asked = await this.#asked(persona, stepUp.challenge_id, "approve", request_id);
    if (asked.card_id !== card_id || asked.approved_action_digest !== digest) throw refuse("This passkey answer was given for another approval. Start again.", request_id);
    if (await this.deps.db.prepare("SELECT 1 AS used FROM passkey_approvals WHERE challenge_id = ?").bind(asked.challenge_id).first()) throw refuse("This passkey answer was already used. Start again.", request_id);
    const who = this.#who(persona);
    const passkey = await this.deps.db.prepare("SELECT credential_id, public_key, alg, sign_count FROM passkeys WHERE org_id = ? AND demo_run = ? AND actor_id = ? AND credential_id = ?").bind(...who, stepUp.credential_id).first<PasskeyRow>();
    if (!passkey) throw refuse("This passkey is not registered in this demo run. Register it first.", request_id);
    const { sign_count } = await verifyAssertion(stepUp.assertion, passkey, asked.challenge, this.deps.site).catch((error: unknown) => {
      if (error instanceof PasskeyError) throw refuse(error.message, request_id);
      throw error;
    });
    return {
      statements: (id, at) => [
        this.deps.db.prepare("INSERT INTO passkey_approvals (challenge_id, card_id, credential_id, request_id, used_at) VALUES (?, ?, ?, ?, ?)").bind(asked.challenge_id, card_id, passkey.credential_id, id, at),
        this.deps.db.prepare("UPDATE passkeys SET sign_count = MAX(sign_count, ?) WHERE org_id = ? AND demo_run = ? AND credential_id = ?").bind(sign_count, who[0], who[1], passkey.credential_id)
      ]
    };
  }
}
