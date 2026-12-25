import { describe, expect, it } from "vitest";
import worker, { depsFromEnv, type Env } from "./index.js";
import { newPreviewQuoteKey, previewBuyer, PreviewIssuerKeys } from "./preview.js";
import { SupplierState, type DurableObjectNamespaceLike } from "./state-do.js";

const PV_BUYER = "https://spendwrit-pv-buyer.pages.dev";
const PR16 = "https://pr-16.spendwrit-pv-supplier-a.pages.dev";

function state(): DurableObjectNamespaceLike {
  const map = new Map<string, unknown>();
  const object = new SupplierState({ storage: { get: async (k) => map.get(k), put: async (k, v) => void map.set(k, v), delete: async (k) => map.delete(k) } });
  return { idFromName: (name) => name, get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }) };
}

describe("the buyer a preview trusts", () => {
  it("is the same PR's alias, and nothing else", () => {
    expect(previewBuyer(`${PR16}/api/quotes`, PV_BUYER, "a")).toBe("https://pr-16.spendwrit-pv-buyer.pages.dev");
    for (const url of [
      "https://spendwrit-pv-supplier-a.pages.dev/",
      "https://main.spendwrit-pv-supplier-a.pages.dev/",
      "https://pr-0.spendwrit-pv-supplier-a.pages.dev/",
      "https://pr-16.spendwrit-pv-supplier-b.pages.dev/",
      "https://pr-16.other-supplier-a.pages.dev/",
      "https://pr-16.spendwrit-pv-supplier-a.pages.dev.evil.example/",
      "https://pr-16.spendwrit-pv-supplier-a.pages.dev:8443/",
      "http://pr-16.spendwrit-pv-supplier-a.pages.dev/"
    ]) expect(previewBuyer(url, PV_BUYER, "a"), url).toBeNull();
    expect(previewBuyer(PR16, "https://evil.example", "a")).toBeNull();
  });

  it("applies to previews only; production trusts AUTHORITY_ISSUER whatever the host", async () => {
    const QUOTE_SIGNING_JWK = await newPreviewQuoteKey("a");
    const base: Env = { SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state(), QUOTE_SIGNING_JWK };
    expect((await depsFromEnv({ ...base, DEPLOYMENT: "preview", AUTHORITY_ISSUER: PV_BUYER }, PR16)).expectedIssuer).toBe("https://pr-16.spendwrit-pv-buyer.pages.dev");
    expect((await depsFromEnv({ ...base, AUTHORITY_ISSUER: "https://spendwrit-buyer.pages.dev" }, PR16)).expectedIssuer).toBe("https://spendwrit-buyer.pages.dev");
  });
});

describe("the preview quote key", () => {
  it("is made once and kept in the supplier's state", async () => {
    const env: Env = { DEPLOYMENT: "preview", SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state(), AUTHORITY_ISSUER: PV_BUYER };
    const first = await depsFromEnv(env, PR16);
    expect(first.signer.kid).toMatch(/^preview-supplier-a-quote-[A-Za-z0-9_-]{8}$/);
    expect((await depsFromEnv(env, PR16)).signer.kid).toBe(first.signer.kid);
    const ns = state();
    const op = async (candidate: string) => ((await (await ns.get(null).fetch("https://supplier-state/op", { method: "POST", body: JSON.stringify({ op: "preview_quote_key", candidate }) })).json()) as { value: string }).value;
    expect([await op("one"), await op("two")]).toEqual(["one", "one"]);
  });

  it("is never made outside preview and local: no secret means 503", async () => {
    for (const DEPLOYMENT of [undefined, "production", "Preview"]) {
      const env: Env = { ...(DEPLOYMENT ? { DEPLOYMENT } : {}), SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state() };
      expect((await worker.fetch(new Request(`${PR16}/.well-known/jwks.json`), env)).status).toBe(503);
    }
  });
});

describe("a preview buyer's mandate keys", () => {
  const BUYER16 = "https://pr-16.spendwrit-pv-buyer.pages.dev";
  const key = (kid: string, extra: object = {}) => ({ kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43), kid, ...extra });
  const serving = (keys: unknown, status = 200) => {
    const calls: string[] = [];
    let now = 1000;
    const source = new PreviewIssuerKeys(async (url) => (calls.push(url), Response.json({ keys }, { status })), () => now);
    return { calls, source, later: (s: number) => void (now += s) };
  };

  it("are the public mandate keys at that buyer only, never its receipt or approval keys", async () => {
    const { source, calls } = serving([key("preview-buyer-receipt-aaaa"), key("preview-buyer-mandate-bbbb"), key("preview-buyer-approval-cccc"), key("buyer-mandate-2027-01"), key("preview-buyer-mandate-dddd", { d: "secret" })]);
    expect((await source.get(BUYER16))?.keys.map((k) => k.kid)).toEqual(["preview-buyer-mandate-bbbb"]);
    expect(calls).toEqual([`${BUYER16}/.well-known/jwks.json`]);
  });

  it("are kept for a minute, per buyer; a failed read is not kept", async () => {
    const ok = serving([key("preview-buyer-mandate-bbbb")]);
    await ok.source.get(BUYER16);
    await ok.source.get(BUYER16);
    expect(ok.calls).toHaveLength(1);
    await ok.source.get("https://pr-17.spendwrit-pv-buyer.pages.dev");
    ok.later(61);
    await ok.source.get(BUYER16);
    expect(ok.calls).toHaveLength(3);
    for (const bad of [serving([]), serving("no"), serving([key("preview-buyer-mandate-bbbb")], 302)]) {
      expect(await bad.source.get(BUYER16)).toBeUndefined();
      expect(await bad.source.get(BUYER16)).toBeUndefined();
      expect(bad.calls).toHaveLength(2);
    }
  });

  it("production and a preview without a PR alias never fetch them", async () => {
    const jwk = await newPreviewQuoteKey("a");
    for (const [env, url] of [
      [{}, "https://spendwrit-supplier-a.pages.dev/ucp/v1/checkout-sessions/chk_1/complete"],
      [{ DEPLOYMENT: "preview", AUTHORITY_ISSUER: PV_BUYER }, "https://spendwrit-pv-supplier-a.pages.dev/ucp/v1/checkout-sessions/chk_1/complete"]
    ] as [Env, string][]) {
      const original = globalThis.fetch;
      const calls: unknown[] = [];
      globalThis.fetch = (async (input: unknown) => (calls.push(input), new Response("no", { status: 404 }))) as typeof fetch;
      try {
        expect((await depsFromEnv({ SUPPLIER_CONFIG: "a", QUOTE_SIGNING_JWK: jwk, SUPPLIER_STATE: state(), ...env }, url)).issuerJwks).toBeUndefined();
      } finally {
        globalThis.fetch = original;
      }
      expect(calls).toEqual([]);
    }
  });
});
