/**
 * Judge-mode persona switch (design §1 judge path, §4 "Sessions and personas"): the endpoint that
 * issues the signed `__Host-spendwrit_session` cookie that session.ts verifies. Sandbox only; every
 * persona is a synthetic member of the fictional Juniper Bakery Co.
 *
 *   GET  /api/session          the current persona from the cookie, or 401 session-required
 *   POST /api/session          { "persona": "requester" | "manager" | ... } → Set-Cookie, persona
 *   POST /api/session/reset    "Reset demo": the old run's spend history is retired and a fresh demo
 *                              run (empty history and budget) starts, same persona
 *
 * The browser never chooses the actor ID, role or org: it names one of the five labelled demo
 * personas and the authority maps it. The run claim is server-assigned (random) and kept across
 * switches, so the requester and the manager act on the same sandbox run; only "Reset demo" starts
 * a new one. POSTs must come from the buyer's own origin (Origin header; see buyerOriginAllowed)
 * with a JSON body, which also forces a CORS preflight that the authority never answers. Without a
 * usable SESSION_HMAC_KEY (unset, or not base64url of at least 32 bytes) the switch answers 503 and
 * issues nothing (fail closed).
 *
 * Every session this switch issues carries a run, so the kill switch a judge-mode owner works is
 * that run's own (payments/src/kill-switch.ts): it cannot reach another visitor's run, and "Reset
 * demo" leaves it behind with the old run. Reset also revokes the old run's open mandates (cards).
 */
import type { Role } from "@spendwrit/contracts";
import { json, ProblemError } from "./http.js";
import { base64url } from "./ids.js";
import { addressKey, runKey, withinLimit, type RateLimiter } from "./rate-limit.js";
import type { PaymentsStore } from "../payments/src/store.js";
import type { Store } from "./store.js";
import { SESSION_COOKIE, sessionKeyUsable, signSession, type Persona, type PersonaResolver } from "./session.js";

/** The labelled demo personas the buyer's switch offers (sites/buyer/public/index.html). Synthetic people. */
export const DEMO_PERSONAS = {
  requester: { sub: "usr_requester_rowan", role: "requester", name: "Rowan (requester, synthetic)" },
  manager: { sub: "usr_manager_mara", role: "manager", name: "Mara (manager, synthetic)" },
  receiver: { sub: "usr_receiver_kim", role: "receiver", name: "Kim (receiver, synthetic)" },
  owner: { sub: "usr_owner_june", role: "owner", name: "June (owner, synthetic)" },
  "solo-owner": { sub: "usr_owner_june", role: "solo_owner", name: "June (solo owner, synthetic)" }
} as const satisfies Record<string, { sub: string; role: Role; name: string }>;

export type DemoPersona = keyof typeof DEMO_PERSONAS;
export const DEMO_ORG = "org_juniper_bakery";
/** Session lifetime: one judging sitting. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;
const MAX_BODY_BYTES = 1024;

/**
 * The buyer origins this deployment answers. Always BUYER_ORIGIN exactly. On a preview deployment
 * only, also that Pages project's per-PR branch alias, `https://pr-<N>.<project>.pages.dev`
 * (.github/scripts/lib/targets.mjs pagesUrl), matched whole: no other subdomain, suffix, port,
 * path, userinfo or scheme. Production accepts BUYER_ORIGIN only.
 */
export function buyerOriginAllowed(origin: string | null, buyerOrigin: string, deployment: string | undefined): boolean {
  if (origin === null) return false;
  if (origin === buyerOrigin) return true;
  if (deployment !== "preview") return false;
  const project = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?)\.pages\.dev$/.exec(buyerOrigin)?.[1];
  if (!project) return false;
  const m = /^https:\/\/pr-([1-9][0-9]{0,5})\.([a-z0-9-]+)\.pages\.dev$/.exec(origin);
  return m !== null && m[2] === project;
}

/**
 * The "Reset demo" retirement of one run, in one D1 transaction: its spend stops counting as
 * history or budget use, and its open mandates (cards) are revoked (never reopened). Other runs are
 * untouched.
 */
export function endDemoRun(store: Store, payments: PaymentsStore, nowMs: () => number): (org_id: string, demo_run: string) => Promise<void> {
  return async (org_id, demo_run) => {
    const at = new Date(nowMs()).toISOString().replace(/\.\d{3}Z$/, "Z");
    await store.db.batch([store.deactivateDemoRun(org_id, demo_run), payments.revokeRunCards(org_id, demo_run, at), payments.revokeMandates(org_id, demo_run, at)]);
  };
}

export interface PersonaSwitchOptions {
  secret: string | undefined;
  buyerOrigin: string;
  /** The DEPLOYMENT var ("production" | "preview" | "local"); only "preview" accepts PR branch aliases. */
  deployment?: string;
  sessions: PersonaResolver;
  nowSeconds: () => number;
  /** A new demo run ID (pattern ^[A-Za-z0-9_-]{1,64}$). */
  newRun?: () => string;
  /** "Reset demo": retire the old run's spend history and revoke its open mandates (cards). */
  endRun?: (org_id: string, demo_run: string) => Promise<void>;
  /** POSTs that start a run count per address; persona switches inside a run count per run (rate-limit.ts). */
  limiter?: RateLimiter | undefined;
}

export interface SessionView {
  persona: DemoPersona;
  actor_id: string;
  role: Role;
  org_id: string;
  demo_run: string;
  display_name: string;
  /** Present on the POST answers (the cookie's expiry); GET cannot read it from the resolver. */
  expires_at?: string;
  label: string;
}

const LABEL = "Judge-mode demo persona (labelled, synthetic). Sandbox only: no real money, messages or orders.";

const randomRun = () => `run_${base64url(crypto.getRandomValues(new Uint8Array(12)))}`;

function personaFor(p: Persona): DemoPersona | null {
  const hit = (Object.entries(DEMO_PERSONAS) as [DemoPersona, (typeof DEMO_PERSONAS)[DemoPersona]][]).find(([, v]) => v.sub === p.actor_id && v.role === p.role);
  return hit && p.org_id === DEMO_ORG ? hit[0] : null;
}

function isDemoPersona(value: unknown): value is DemoPersona {
  return typeof value === "string" && Object.hasOwn(DEMO_PERSONAS, value);
}

export class PersonaSwitch {
  private readonly newRun: () => string;

  constructor(private readonly options: PersonaSwitchOptions) {
    this.newRun = options.newRun ?? randomRun;
  }

  /** True for the paths this switch answers (before the authority's session check). */
  handles(request: Request): boolean {
    const path = new URL(request.url).pathname;
    return path === "/api/session" || path === "/api/session/reset";
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/api/session" && request.method === "GET") {
      const current = await this.options.sessions.resolve(request);
      const persona = current && personaFor(current);
      if (!current || !persona) {
        throw new ProblemError("sessionRequired");
      }
      return json(this.view(persona, current.demo_run ?? "default", null));
    }
    if (request.method !== "POST") {
      throw new ProblemError("notFound");
    }
    if (!buyerOriginAllowed(request.headers.get("origin"), this.options.buyerOrigin, this.options.deployment)) {
      throw new ProblemError("invalidRequest", { detail: "The persona switch only answers the Buyer Desk's own origin" });
    }
    const secret = this.options.secret;
    if (secret === undefined || !(await sessionKeyUsable(secret))) {
      throw new ProblemError("misconfigured", { detail: "SESSION_HMAC_KEY is not set or not usable; no persona session can be issued" });
    }
    const current = await this.options.sessions.resolve(request);
    const switching = path === "/api/session" && current?.demo_run !== undefined;
    if (!(await withinLimit("SESSION_LIMITER", this.options.limiter, switching ? runKey(current.org_id, current.demo_run!) : addressKey(request)))) {
      throw new ProblemError("rateLimited", { detail: "Too many demo sessions were started or switched in the last minute. Nothing was changed; wait a minute and try again." });
    }
    const body = await readBody(request);
    let persona: DemoPersona;
    let run: string;
    if (path === "/api/session/reset") {
      persona = (current && personaFor(current)) ?? "requester";
      if (current?.demo_run !== undefined && this.options.endRun) {
        await this.options.endRun(current.org_id, current.demo_run);
      }
      run = this.newRun();
    } else {
      if (!isDemoPersona(body.persona)) {
        throw new ProblemError("invalidRequest", { detail: `persona must be one of ${Object.keys(DEMO_PERSONAS).join(", ")}` });
      }
      persona = body.persona;
      run = current?.demo_run ?? this.newRun();
    }
    const exp = this.options.nowSeconds() + SESSION_TTL_SECONDS;
    const { sub, role } = DEMO_PERSONAS[persona];
    const value = await signSession({ sub, role, org: DEMO_ORG, exp, run }, secret);
    const cookie = `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`;
    return json(this.view(persona, run, exp), 200, { "set-cookie": cookie });
  }

  private view(persona: DemoPersona, run: string, exp: number | null): SessionView {
    const p = DEMO_PERSONAS[persona];
    const view: SessionView = { persona, actor_id: p.sub, role: p.role, org_id: DEMO_ORG, demo_run: run, display_name: p.name, label: LABEL };
    if (exp !== null) view.expires_at = new Date(exp * 1000).toISOString();
    return view;
  }
}

async function readBody(request: Request): Promise<{ persona?: unknown }> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) {
    throw new ProblemError("invalidRequest", { detail: "Content-Type must be application/json" });
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new ProblemError("invalidRequest", { detail: "body too large" });
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as { persona?: unknown };
    }
  } catch {
    /* fall through */
  }
  throw new ProblemError("invalidRequest", { detail: "body must be a JSON object" });
}
