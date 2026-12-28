/**
 * The signed files suppliers publish: one type label each, the fixed production keys, and what an
 * AgentFacts file must say. Synthetic data only; every private key is made here.
 */
import { readFileSync } from "node:fs";
import type { PublicJwk } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { signedAgentFacts } from "../../supplier-kit/src/agentfacts.js";
import { CONFIGS } from "../../supplier-kit/src/configs.js";
import { signCompactJcs, signerFromJwk } from "../../supplier-kit/src/keys.js";
import { newPreviewQuoteKey } from "../../supplier-kit/src/preview.js";
import { verifyAgentFacts } from "../src/agentfacts.js";
import { readSignedFile, verifyCompact, type SignedType } from "../src/supplier-files.js";
import { pinsFor, SUPPLIER_KEY_PINS } from "../src/supplier-keys.js";
import { SUPPLIER_DIRECTORY } from "../src/suppliers.js";
import { T0 } from "./harness.js";

const NOW = T0 / 1000;
const A = SUPPLIER_DIRECTORY["spendwrit-supplier-a"];
const TYPES: SignedType[] = ["spendwrit-quote+jws", "spendwrit-agentfacts+jws", "spendwrit-payout+jws"];
const signer = async () => signerFromJwk(await newPreviewQuoteKey("a"));

describe("the fixed supplier keys", () => {
  it("are exactly the key files committed for the three supplier sites", () => {
    expect(Object.keys(SUPPLIER_KEY_PINS).sort()).toEqual(Object.keys(SUPPLIER_DIRECTORY).sort());
    for (const [id, keys] of Object.entries(SUPPLIER_KEY_PINS)) {
      const file = new URL(`../../../sites/${id.replace("spendwrit-", "")}/public/.well-known/jwks.json`, import.meta.url);
      expect(keys).toEqual((JSON.parse(readFileSync(file, "utf8")) as { keys: PublicJwk[] }).keys);
      for (const key of keys) expect(Object.keys(key).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
    }
  });
  it("apply everywhere but on previews and local runs", () => {
    for (const deployment of ["production", "Preview", "", undefined]) expect(pinsFor(deployment)).toBe(SUPPLIER_KEY_PINS);
    for (const deployment of ["preview", "local"]) expect(pinsFor(deployment)).toBeNull();
  });
});

describe("type labels", () => {
  it.each(TYPES)("a token signed as %s is accepted as that and as nothing else", async (typ) => {
    const s = await signer();
    const jws = await signCompactJcs({ alg: "ES256", kid: s.kid, typ }, { hello: 1 }, s.privateKey);
    for (const asked of TYPES) expect((await verifyCompact(jws, asked, [s.publicJwk])).ok).toBe(asked === typ);
  });
  it("a token without a label is refused", async () => {
    const s = await signer();
    const jws = await signCompactJcs({ alg: "ES256", kid: s.kid }, { hello: 1 }, s.privateKey);
    for (const typ of TYPES) expect(await verifyCompact(jws, typ, [s.publicJwk])).toMatchObject({ ok: false, at: "header" });
  });
});

describe("AgentFacts", () => {
  /** A real Supplier A file with some members changed, signed again. */
  async function check(change: (facts: Record<string, unknown>) => void = () => {}, now_ms = T0) {
    const s = await signer();
    const facts = structuredClone((await signedAgentFacts(CONFIGS.a, s, NOW)).agentfacts) as Record<string, unknown>;
    change(facts);
    const jws = await signCompactJcs({ alg: "ES256", kid: s.kid, typ: "spendwrit-agentfacts+jws" }, facts, s.privateKey);
    return verifyAgentFacts(jws, [s.publicJwk], A, s.kid, now_ms);
  }
  it("of the Supplier Kit are valid for 24 hours, then expired", async () => {
    for (const letter of ["a", "b", "c"] as const) {
      const s = await signer();
      const { jws } = await signedAgentFacts(CONFIGS[letter], s, NOW);
      expect((await verifyAgentFacts(jws, [s.publicJwk], SUPPLIER_DIRECTORY[`spendwrit-supplier-${letter}`], s.kid, T0)).result).toBe("valid");
    }
    expect((await check(undefined, T0 + 86_400_000 - 1000)).result).toBe("valid");
    const late = await check(undefined, T0 + 86_400_000);
    expect(late.result).toBe("expired");
    expect(late.checks.at(-1)).toEqual({ check: "agentfacts.valid_until", result: "fail", reason_code: "VENDOR_AGENTFACTS_INVALID" });
  });
  it.each<[string, (f: Record<string, unknown>) => void]>([
    ["another merchant ID", (f) => (f.id = "spendwrit-supplier-b")],
    ["another name", (f) => (f.label = "Supplier A Office Furniture")],
    ["another web address", (f) => (f.provider = { name: A.name, url: "https://evil.example" })],
    ["a service address elsewhere", (f) => (f.endpoints = { static: [`${A.origin}/api/quotes`, `${A.origin}.evil.example/api/quotes`] })],
    ["no service address", (f) => (f.endpoints = { static: [] })],
    ["no expiry", (f) => delete f.exp],
    ["an expiry more than 24 hours away", (f) => (f.exp = NOW + 86_401)],
    ["an issue time in the future", (f) => Object.assign(f, { iat: NOW + 3600, exp: NOW + 7200 })],
    ["no synthetic mark", (f) => delete f.synthetic]
  ])("with %s are refused", async (_, change) => {
    expect((await check(change)).result).toBe("wrong_details");
  });
  it("signed with another of the supplier's keys than the quote are refused", async () => {
    const [one, two] = [await signer(), await signer()];
    const { jws } = await signedAgentFacts(CONFIGS.a, one, NOW);
    expect((await verifyAgentFacts(jws, [one.publicJwk, two.publicJwk], A, two.kid, T0)).result).toBe("bad_signature");
  });
});

describe("readSignedFile", () => {
  it("sends anew for the second try, stops the slow one, and never throws", async () => {
    const signals: AbortSignal[] = [];
    const jws = await readSignedFile(async (signal) => {
      signals.push(signal);
      if (signals.length === 1) return new Promise<Response>(() => {});
      return Response.json({ jws: "a.b.c" });
    }, 20);
    expect(jws).toBe("a.b.c");
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(signals[0]).not.toBe(signals[1]);
    expect(await readSignedFile(() => Promise.reject(new Error("offline")), 20)).toBeNull();
    expect(await readSignedFile(() => { throw new Error("offline"); }, 20)).toBeNull();
  });
  it("refuses a redirect and a file that is too large", async () => {
    expect(await readSignedFile(async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }), 20)).toBeNull();
    expect(await readSignedFile(async () => Response.json({ jws: "a".repeat(70_000) }), 200)).toBeNull();
  });
});
