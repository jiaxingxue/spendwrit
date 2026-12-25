import { describe, expect, it } from "vitest";
import worker, { depsFromEnv, type Env } from "./index.js";
import { newPreviewQuoteKey, previewBuyer } from "./preview.js";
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
