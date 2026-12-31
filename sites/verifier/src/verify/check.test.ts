// The Verifier's own checks on real signed chains (throwaway keys, synthetic purchases): which keys
// it trusts, what it refuses, and that a purchase that was not paid never reads as paid.
import { describe, expect, it } from "vitest";
import { POLICY_ALLOWANCE_STATEMENT } from "@spendwrit/contracts";
import { CREATE_ID, QUOTE_ID, purchaseChain, type Ending, type Held, type Unheld } from "../../../../tests/support/purchase-chain";
import { approvalResult, check, stoppedAtCheckout, evidence, loadKeys, pinsFor, summarize, tampered, verifyPurchase, type Pins } from "./check";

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

  it.each([["overcharge", "declined", "not_paid", /set up as a test in which Supplier C charges \$1\.00 more/], ["supplier_note", "within limit", "paid", /set up as a test in which Supplier C sends a note/]] as const)("says from the signed receipt that a purchase was the %s test, and changes nothing else", async (test, ending, outcome, words) => {
    const read = async (mark?: string) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending, undefined, undefined, mark);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict;
    };
    const [marked, plain, other] = [await read(`demo.supplier_c_${test}_test`), await read(), await read("demo.something_else")];
    expect(marked).toMatchObject({ ok: true, purchase: { outcome, test: expect.stringMatching(words) } });
    expect(marked.purchase!.text).toBe(plain.purchase!.text);
    for (const v of [plain, other]) expect(v.purchase).not.toHaveProperty("test");
  });

  it("says when nobody had to approve a paid purchase, in the mandate's words, and only then", async () => {
    const text = async (ending: Ending) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict.purchase!.text;
    };
    expect(await text("within limit")).toContain(`${POLICY_ALLOWANCE_STATEMENT}.`);
    expect(await text("paid")).not.toContain("no approval");
  });

  it("a purchase with a gift card: says whether the owner approved it, from the signed approval", async () => {
    const summary = async (ending: Ending) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict.purchase!;
    };
    expect(await summary("gift card, owner")).toMatchObject({ outcome: "paid", text: expect.stringContaining("and the owner approved it") });
    for (const ending of ["gift card, manager", "gift card, nobody"] as const) expect((await summary(ending)).text, ending).toContain("No approval by the owner is recorded, which the buyer's rules don't allow.");
    expect(await summary("gift card, waiting")).toMatchObject({ outcome: "not_paid", text: expect.stringContaining("always needs the owner's approval, whatever the amount.") });
    expect((await summary("paid")).text).not.toContain("gift card");
  });

  it("reads the goods receipt itself: only one, by a receiver who neither asked nor approved, counts", async () => {
    const read = async (ending: Ending) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending);
      const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
      expect(verdict).toMatchObject({ ok: true, purchase: { outcome: "paid" } });
      return verdict.purchase!.text;
    };
    expect(await read("paid")).not.toMatch(/goods/i);
    expect(await read("received")).toMatch(/^Paid, goods received: .*A receiver who neither asked for nor approved the purchase confirmed that the goods arrived\.$/);
    expect(await read("received by the approver")).toMatch(/^Paid: .*someone who asked for or approved the purchase/);
    expect(await read("received twice")).toMatch(/^Paid: .*more than once/);
  });

  it.each([["stopped", "not_paid"], ["declined", "not_paid"], ["denied", "not_paid"], ["unknown", "unknown"], ["charged twice", "unknown"], ["no quotes", "unknown"]] as [Ending, string][])("a genuine chain of a purchase that was %s verifies but does not read as paid", async (ending, outcome) => {
    const { chain, jwks } = await purchaseChain(BUYER, ending);
    const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.ok).toBe(true);
    expect(verdict.purchase!.outcome).toBe(outcome);
  });

  it("a purchase the policy blocked is named as blocked, about this request only", async () => {
    const { chain } = await purchaseChain(BUYER);
    const own = chain.receipts.filter((r) => ["requisition_created", "precheck_decided"].includes(r.event));
    expect(summarize(own, CREATE_ID)).toMatchObject({ outcome: "not_paid", text: "No payment is recorded for this request." });
    // A failed check alone, such as one that sends it to the owner, is no block.
    const with_ = (change: object) => own.map((r) => (r.event === "precheck_decided" ? { ...r, ...change } : r));
    expect(summarize(with_({ checks: [{ check: "jev.j2", result: "fail" }] }), CREATE_ID)!.text).toBe("No payment is recorded for this request.");
    expect(summarize(with_({ outcome: "BLOCK" }), CREATE_ID)).toMatchObject({ outcome: "not_paid", text: "Blocked by policy. No payment was made for this request." });
  });

  it("says how and where an approval was decided, from the signed receipt", async () => {
    const said = async (ending: Ending, method: "inbox" | "slack" | "inbox_passkey") => {
      const { chain, jwks } = await purchaseChain(BUYER, ending, "preview-buyer", method);
      expect((await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict.ok).toBe(true);
      return chain.receipts.map(approvalResult).filter(Boolean);
    };
    expect(await said("denied", "slack")).toEqual(["denied in Slack"]);
    expect(await said("paid", "slack")).toEqual(["approved in Slack"]);
    expect(await said("paid", "inbox")).toEqual(["approved in the approver inbox"]);
    expect(await said("paid", "inbox_passkey")).toEqual(["approved in the approver inbox, with a passkey"]);
    expect(await said("within limit", "inbox")).toEqual([]);
    // A receipt that names no result, or a method this page doesn't know, claims neither.
    const approval = (await purchaseChain(BUYER)).chain.receipts.find((r) => r.event === "approval_decided")!;
    expect(approvalResult({ ...approval, outcome: undefined })).toBeNull();
    expect(approvalResult({ ...approval, approver_signature: { ...approval.approver_signature!, method: "constructor" as "inbox" } })).toBe("approved");
  });

  it("fails a purchase that needed the owner's passkey when its signed approval has none", async () => {
    const read = async (ending: Ending, method: "inbox" | "slack" | "inbox_passkey", needed = true) => {
      const { chain, jwks } = await purchaseChain(BUYER, ending, "preview-buyer", method, undefined, needed);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict;
    };
    expect(await read("paid", "inbox_passkey")).toMatchObject({ ok: true, passkey: true });
    for (const method of ["inbox", "slack"] as const) expect(await read("paid", method)).toMatchObject({ ok: false, passkey: false, bound: true, report: { valid: true } });
    expect(await read("denied", "inbox")).toMatchObject({ ok: true, passkey: null });
    expect(await read("paid", "inbox", false)).toMatchObject({ ok: true, passkey: null });
  });

  it("a purchase held for changed payout details passes only if an owner confirmed exactly those, with a passkey, before it was paid", async () => {
    const read = async (held: Held) => {
      const { chain, jwks } = await purchaseChain(BUYER, "paid", "preview-buyer", "inbox", "demo.supplier_c_payout_change_test", false, held);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict;
    };
    // The manager's earlier approval needed no passkey, and doesn't stand in for the owner's.
    expect(await read("confirmed")).toMatchObject({ ok: true, passkey: true, payout: true, purchase: { outcome: "paid", test: expect.stringContaining("changes its payout details") as unknown } });
    expect(await read("waiting")).toMatchObject({ ok: true, passkey: null, payout: null, purchase: { outcome: "not_paid" } });
    expect(await read("skipped")).toMatchObject({ ok: false, passkey: false, payout: false, report: { valid: true } });
    expect(await read("by a manager")).toMatchObject({ ok: false, passkey: false, payout: false });
    for (const held of ["not confirmed", "other details", "paid by others"] as const) expect(await read(held), held).toMatchObject({ ok: false, passkey: true, payout: false, report: { valid: true } });
  });

  it("a purchase paid by other payout details than at its award passes only if an owner confirmed those before, on another purchase", async () => {
    const read = async (unheld: Unheld) => {
      const { chain, jwks } = await purchaseChain(BUYER, "paid", "preview-buyer", "inbox", undefined, false, undefined, unheld);
      return (await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher)).verdict;
    };
    expect(await read("nothing changed")).toMatchObject({ ok: true, payout: null });
    expect(await read("confirmed on another purchase")).toMatchObject({ ok: true, payout: true });
    for (const unheld of ["never confirmed", "confirmed there by a manager", "reason only"] as const) expect(await read(unheld), unheld).toMatchObject({ ok: false, payout: false, report: { valid: true } });
  });

  it("the downloaded evidence verifies again on its own, and holds the result it was saved with", async () => {
    const { chain, jwks } = await purchaseChain(BUYER, "denied");
    const x = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    const saved = JSON.parse(JSON.stringify(evidence(CREATE_ID, "2027-01-12T18:00:00Z", x, pins)));
    expect(saved).toMatchObject({ synthetic: true, request_id: CREATE_ID, checked_at: "2027-01-12T18:00:00Z", result: { verified: true, purchase: { outcome: "not_paid" } }, keys: { issuer: BUYER, jwks_uri: `${BUYER}/.well-known/jwks.json` } });
    expect(saved.receipts).toEqual(chain);
    const keys = { jwks: saved.keys.jwks, receiptKids: saved.keys.receipt_kids, approverKids: saved.keys.approval_kids };
    expect((await check(saved.receipts, CREATE_ID, pins, keys)).ok).toBe(true);
    expect(JSON.stringify(saved.keys)).not.toContain('"d"'); // public keys only
  });

  it("an unknown quote round is not described as an unknown payment", async () => {
    const { chain, jwks } = await purchaseChain(BUYER, "no quotes");
    const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
    expect(verdict.purchase!.text).toContain("No card");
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

it("knows which receipts belong to the purchase asked about, and which one stopped it", async () => {
  const { chain, jwks } = await purchaseChain(BUYER, "stopped", "preview-buyer", "inbox", undefined, false, undefined, undefined, true);
  const { verdict } = await verifyPurchase(CREATE_ID, pins, server(chain, jwks).fetcher);
  expect(verdict.ok).toBe(true);
  expect(verdict.own.map((r) => r.seq)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  expect(verdict.own.filter(stoppedAtCheckout)).toEqual([verdict.own.at(-1)]);
  const paid = await purchaseChain(BUYER);
  expect(paid.chain.receipts.some(stoppedAtCheckout)).toBe(false);
  const edited = tampered(chain)!;
  expect((await verifyPurchase(CREATE_ID, pins, server(edited.chain, jwks).fetcher)).verdict.own).toEqual([]);
});
