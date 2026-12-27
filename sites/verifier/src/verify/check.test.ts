// The Verifier's own checks on real signed chains (throwaway keys, synthetic purchases): which keys
// it trusts, what it refuses, and that a purchase that was not paid never reads as paid.
import { describe, expect, it } from "vitest";
import { POLICY_ALLOWANCE_STATEMENT } from "@spendwrit/contracts";
import { CREATE_ID, QUOTE_ID, purchaseChain, type Ending } from "../../../../tests/support/purchase-chain";
import { check, loadKeys, pinsFor, tampered, verifyPurchase, type Pins } from "./check";

const PREVIEW = "https://pr-16.spendwrit-pv-verifier.pages.dev";
const BUYER = "https://pr-16.spendwrit-pv-buyer.pages.dev";
const pins = pinsFor(PREVIEW)!;
const server = (chain: unknown, jwks: unknown) => {
  const urls: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    urls.push(url);
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    return Response.json(url.endsWith("jwks.json") ? jwks : chain);
  };
  return { urls, fetcher };
};

describe("which buyer and which keys", () => {
  it("production trusts the production buyer, a preview only its own PR's buyer, anything else nobody", () => {
    expect(pinsFor("https://spendwrit-verifier.pages.dev")?.issuer).toBe("https://spendwrit-buyer.pages.dev");
    expect(pins.issuer).toBe(BUYER);
    for (const o of ["https://spendwrit-pv-verifier.pages.dev", "https://pr-16.spendwrit-verifier.pages.dev", "https://pr-16.spendwrit-pv-verifier.pages.dev.evil.test", "http://localhost:8788"]) expect(pinsFor(o), o).toBeNull();
  });

  it("production refuses preview keys and a preview refuses production keys", async () => {
    const real = pinsFor("https://spendwrit-verifier.pages.dev")!;
    for (const [p, prefix] of [[real, "preview-buyer"], [pins, "buyer"]] as [Pins, string][]) {
      const { jwks } = await purchaseChain(p.issuer as "https://x", "paid", prefix);
      await expect(loadKeys(p, async () => Response.json(jwks))).rejects.toThrow(/no receipt-signing key/);
    }
  });

  it("sorts keys by purpose: the mandate key signs neither receipts nor approvals", async () => {
    const { jwks } = await purchaseChain(BUYER);
    const keys = await loadKeys(pins, async () => Response.json(jwks));
    expect(keys.receiptKids).toEqual(["preview-buyer-receipt-test"]);
    expect(keys.approverKids).toEqual(["preview-buyer-approval-test"]);
    expect(keys.jwks.keys).toHaveLength(2);
  });

  it("no keys, no verdict", async () => {
    await expect(loadKeys(pins, async () => new Response("{}", { status: 503 }))).rejects.toThrow(/HTTP 503.*Nothing was verified/);
    await expect(loadKeys(pins, async () => { throw new TypeError("network"); })).rejects.toThrow(/could not be reached/);
  });
});

describe("one purchase", () => {
  it("verifies a paid purchase end to end and says which network the card ran on", async () => {
    const { chain, jwks } = await purchaseChain(BUYER);
    const s = server(chain, jwks);
    const { verdict } = await verifyPurchase(CREATE_ID, pins, s.fetcher);
    expect(s.urls.sort()).toEqual([`/api/receipts/chain?request_id=${CREATE_ID}`, `${BUYER}/.well-known/jwks.json`]);
    expect(verdict.report.breaks).toEqual([]);
    expect(verdict).toMatchObject({ ok: true, bound: true, purchase: { outcome: "paid", networks: ["Simulated card network"] } });
  });

  it("says when nobody had to approve a paid purchase, in the mandate's words, and only then", async () => {
    const text = async (ending: Ending) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict.purchase!.text;
    };
    expect(await text("within limit")).toContain(`${POLICY_ALLOWANCE_STATEMENT}.`);
    expect(await text("paid")).not.toContain("no approval");
  });

  it.each([["stopped", "not_paid"], ["declined", "not_paid"], ["denied", "not_paid"], ["unknown", "unknown"], ["charged twice", "unknown"], ["no quotes", "unknown"]] as [Ending, string][])("a genuine chain of a purchase that was %s verifies but does not read as paid", async (ending, outcome) => {
    const { chain, jwks } = await purchaseChain(BUYER, ending);
    const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.ok).toBe(true);
    expect(verdict.purchase!.outcome).toBe(outcome);
  });

  it("an unknown quote round is not described as an unknown payment", async () => {
    const { chain, jwks } = await purchaseChain(BUYER, "no quotes");
    const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.purchase!.text).toContain("no card");
  });

  it("a genuine chain that does not hold the request asked about is not verified", async () => {
    const { chain, jwks } = await purchaseChain(BUYER);
    const { verdict } = await verifyPurchase(QUOTE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.report.valid).toBe(true);
    expect(verdict).toMatchObject({ ok: false, bound: false, purchase: null });
  });

  it("a chain another PR's buyer issued fails, whatever it says about itself", async () => {
    const { chain, jwks } = await purchaseChain("https://pr-17.spendwrit-pv-buyer.pages.dev");
    const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.ok).toBe(false);
    expect(verdict.report.breaks.map((b) => b.checks[0])).toContain("issuer");
  });

  it("raising one amount by a cent is found on exactly that receipt, and the original is untouched", async () => {
    const { chain, jwks } = await purchaseChain(BUYER);
    const before = structuredClone(chain);
    const edited = tampered(chain)!;
    expect(chain).toEqual(before);
    const { report, purchase } = await check(edited.chain, CREATE_ID, pins, await loadKeys(pins, async () => Response.json(jwks)));
    expect(report.valid).toBe(false);
    expect(report.first_break).toMatchObject({ receipt_id: edited.receipt.receipt_id, checks: ["hash", "signature"] });
    expect(purchase).toBeNull();
  });

  it("refuses an ID that is not a request ID before asking anyone, and explains a 404", async () => {
    await expect(verifyPurchase("x", pins, async (url) => { if (url.startsWith("/api")) throw new Error("asked"); return Response.json({}); })).rejects.toThrow();
    const { jwks } = await purchaseChain(BUYER);
    await expect(verifyPurchase(QUOTE_ID, pins, async (url) => (url.startsWith("/api") ? new Response("{}", { status: 404 }) : Response.json(jwks)))).rejects.toThrow(/request that created the purchase/);
  });
});
