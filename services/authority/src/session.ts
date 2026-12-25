/**
 * Persona sessions (design §4 "Sessions and personas"; OpenAPI securityScheme personaSession).
 * The judge-mode persona switch issues an HttpOnly, Secure, SameSite=Strict cookie
 * `__Host-spendwrit_session`; the actor's identity always comes from it, never from a request body.
 *
 * Cookie value: `v1.<base64url(JSON payload)>.<base64url(HMAC-SHA-256 over "v1.<payload>")>`, payload
 * `{ sub, role, org, exp, run? }`. `run` is the sandbox demo run (tenant) the persona switch assigns
 * per visitor or "Reset demo"; history and budget are scoped to it. Absent means "default". The HMAC key is the Worker secret SESSION_HMAC_KEY (base64url, at least
 * 32 bytes). Without it every request is unauthenticated (fail closed).
 * The endpoint that issues this cookie is persona-switch.ts (POST /api/session).
 * SESSION_HMAC_KEY is already a runtime and preview secret in .github/deploy/targets.json.
 */
import type { ActorId, Role } from "@spendwrit/contracts";
import { ACTOR_ID_PATTERN, base64url } from "./ids.js";

export const SESSION_COOKIE = "__Host-spendwrit_session";
const ROLES: readonly Role[] = ["requester", "manager", "receiver", "owner", "solo_owner", "bookkeeper", "system"];

export interface Persona {
  actor_id: ActorId;
  role: Role;
  org_id: string;
  /** Sandbox demo run from the signed `run` claim; absent means DEFAULT_DEMO_RUN. */
  demo_run?: string;
}

const DEMO_RUN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface PersonaResolver {
  resolve(request: Request): Promise<Persona | null>;
}

interface SessionPayload {
  sub: string;
  role: string;
  org: string;
  exp: number;
  run?: string;
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return null;
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    // Canonical encoding only: refuse non-zero padding bits, so each byte
    // string has exactly one accepted text (a flipped low bit in the last
    // character must not still verify).
    if (btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== text) {
      return null;
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function importKey(secret: string): Promise<CryptoKey | null> {
  const raw = fromBase64url(secret);
  if (!raw || raw.length < 32) {
    return null;
  }
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) {
    return null;
  }
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return null;
}

/** True when the secret is a usable HMAC key (base64url of at least 32 bytes). */
export async function sessionKeyUsable(secret: string | undefined): Promise<boolean> {
  return secret !== undefined && secret !== "" && (await importKey(secret)) !== null;
}

/** Builds a cookie value. Used by tests now and by the Day 6 persona switch. */
export async function signSession(payload: SessionPayload, secret: string): Promise<string> {
  const key = await importKey(secret);
  if (!key) {
    throw new Error("session: SESSION_HMAC_KEY must be base64url of at least 32 bytes");
  }
  const body = `v1.${base64url(new TextEncoder().encode(JSON.stringify(payload)))}`;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `${body}.${base64url(mac)}`;
}

export function hmacSessionResolver(secret: string | undefined, nowSeconds: () => number): PersonaResolver {
  let keyPromise: Promise<CryptoKey | null> | undefined;
  return {
    async resolve(request) {
      if (!secret) {
        return null;
      }
      keyPromise ??= importKey(secret);
      const key = await keyPromise;
      const value = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
      if (!key || !value) {
        return null;
      }
      const parts = value.split(".");
      if (parts.length !== 3 || parts[0] !== "v1") {
        return null;
      }
      const mac = fromBase64url(parts[2]!);
      const payloadBytes = fromBase64url(parts[1]!);
      if (!mac || !payloadBytes) {
        return null;
      }
      // crypto.subtle.verify compares in constant time.
      const ok = await crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode(`v1.${parts[1]}`));
      if (!ok) {
        return null;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(payloadBytes));
      } catch {
        return null;
      }
      if (typeof payload !== "object" || payload === null) {
        return null;
      }
      const { sub, role, org, exp, run } = payload as Partial<SessionPayload>;
      if (typeof sub !== "string" || !ACTOR_ID_PATTERN.test(sub) || typeof role !== "string" || !ROLES.includes(role as Role)) {
        return null;
      }
      if (typeof org !== "string" || typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= nowSeconds()) {
        return null;
      }
      if (run !== undefined && (typeof run !== "string" || !DEMO_RUN_PATTERN.test(run))) {
        return null;
      }
      const persona: Persona = { actor_id: sub as ActorId, role: role as Role, org_id: org };
      if (run !== undefined) persona.demo_run = run;
      return persona;
    }
  };
}
