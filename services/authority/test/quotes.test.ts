/** Signed-quote verification, the counter-offer arithmetic, request-body validators and sessions. */
import { describe, expect, it } from "vitest";
import type { PublicJwk, QuoteLine, SignedQuotePayload } from "@spendwrit/contracts";
import { base64url } from "../src/ids.js";
import { applicableVolumeRule, counteredLines, revisionHonoursCounter, verifySignedQuote, type QuoteExpectation } from "../src/quotes.js";
import { hmacSessionResolver, signSession } from "../src/session.js";
import { FixtureSupplierClient, SUPPLIER_DIRECTORY } from "../src/suppliers.js";
import { validateCreateRequisition, validateRequestQuotes } from "../src/validate.js";
import { CHAIRS, T0 } from "./harness.js";
import { componentValidator, expectSchema } from "./schemas.js";

const supplier = SUPPLIER_DIRECTORY["spendwrit-supplier-a"];
const items = [{ line_id: "L1", description: "Ergonomic office chairs", quantity: 20, requirements: ["ergonomic"] }];
const expectation: QuoteExpectation = { quote_request_id: "qrq_test0001", request_id: "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d", merchant_id: supplier.merchant_id, name: supplier.name, origin: supplier.origin, currency: "USD", items, now_ms: T0 };
const body = { ...expectation, requisition_id: "req_test0001", buyer: { org_id: "org_juniper_bakery", origin: "https://spendwrit-buyer.pages.dev" as const }, supplier: { merchant_id: supplier.merchant_id, origin: supplier.origin }, need_by: "2027-01-30", reply_by: "2027-01-13T17:05:00Z", contract_version: "1.0.0" as const };

async function signedQuote(faults = "") {
  const client = new FixtureSupplierClient(() => T0, FixtureSupplierClient.parseFaults(faults));
  const reply = await client.requestQuote(supplier, body, new AbortController().signal);
  if (reply.kind !== "quote") throw new Error("expected a quote");
  return { client, jws: reply.jws, keys: await client.keys(supplier.merchant_id) };
}

function tamperPayload(jws: string, change: (p: { totals: { total: { amount_minor: number } } }) => void): string {
  const [h, p, s] = jws.split(".");
  const payload = JSON.parse(atob(p!.replace(/-/g, "+").replace(/_/g, "/")));
  change(payload);
  return `${h}.${base64url(new TextEncoder().encode(JSON.stringify(payload)))}.${s}`;
}

describe("verifySignedQuote", () => {
  it("accepts a fixture quote and returns a schema-valid payload and the hash of the compact token", async () => {
    const { jws, keys } = await signedQuote();
    const verdict = await verifySignedQuote(jws, keys, expectation);
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expectSchema("signed-quote", { protected_header: { alg: "ES256", kid: verdict.kid, typ: "spendwrit-quote+jws" }, payload: verdict.payload, jws, quote_hash: verdict.quote_hash, synthetic: true });
    expect(verdict.payload.totals.total.amount_minor).toBe(498000);
  });

  it("rejects a bad signature, a changed payload, another supplier's key and a key outside the pinned set", async () => {
    const { jws, keys } = await signedQuote();
    const corrupted = (await signedQuote("spendwrit-supplier-a:bad_signature")).jws;
    expect(await verifySignedQuote(corrupted, (await signedQuote()).keys, expectation)).toMatchObject({ ok: false, reason_code: "QUOTE_SIGNATURE_INVALID" });
    const cheaper = tamperPayload(jws, (p) => (p.totals.total.amount_minor = 1));
    expect(await verifySignedQuote(cheaper, keys, expectation)).toMatchObject({ ok: false, reason_code: "QUOTE_SIGNATURE_INVALID" });
    const otherKeys = await new FixtureSupplierClient(() => T0).keys(supplier.merchant_id);
    expect(await verifySignedQuote(jws, otherKeys, expectation)).toMatchObject({ ok: false, reason_code: "QUOTE_SIGNATURE_INVALID" });
    const renamed: PublicJwk[] = keys.map((k) => ({ ...k, kid: "someone-else" }));
    expect(await verifySignedQuote(jws, renamed, expectation)).toMatchObject({ ok: false, reason_code: "QUOTE_SIGNATURE_INVALID" });
  });

  it("refuses header tricks: alg none, HS256, an embedded jwk or jku", async () => {
    const { jws, keys } = await signedQuote();
    const [, p, s] = jws.split(".");
    for (const header of [{ alg: "none", kid: "spendwrit-supplier-a-fixture", typ: "spendwrit-quote+jws" }, { alg: "HS256", kid: "spendwrit-supplier-a-fixture", typ: "spendwrit-quote+jws" }, { alg: "ES256", kid: "spendwrit-supplier-a-fixture", typ: "spendwrit-quote+jws", jwk: keys[0] }, { alg: "ES256", kid: "spendwrit-supplier-a-fixture", typ: "spendwrit-quote+jws", jku: "https://evil.example/jwks" }]) {
      const token = `${base64url(new TextEncoder().encode(JSON.stringify(header)))}.${p}.${s}`;
      expect(await verifySignedQuote(token, keys, expectation)).toMatchObject({ ok: false, checks: [{ check: "quote.header", result: "fail" }] });
    }
    expect(await verifySignedQuote("not.a.jws!", keys, expectation)).toMatchObject({ ok: false });
  });

  it("checks the payload against what was asked: request IDs, supplier, quantities, arithmetic, currency, expiry", async () => {
    const { jws, keys } = await signedQuote();
    const wrong = async (x: Partial<QuoteExpectation>) => verifySignedQuote(jws, keys, { ...expectation, ...x });
    expect(await wrong({ quote_request_id: "qrq_other0001" })).toMatchObject({ ok: false });
    expect(await wrong({ request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d" })).toMatchObject({ ok: false });
    expect(await wrong({ merchant_id: "spendwrit-supplier-b" })).toMatchObject({ ok: false });
    expect(await wrong({ items: [{ ...items[0]!, quantity: 21 }] })).toMatchObject({ ok: false });
    expect(await wrong({ currency: "EUR" })).toMatchObject({ ok: false });
    expect(await wrong({ now_ms: T0 + 3 * 86_400_000 })).toMatchObject({ ok: false, reason_code: "QUOTE_EXPIRED" });
  });
});

/** What a hostile supplier can do: sign anything it likes with its own valid key. */
async function resigned(change: (p: SignedQuotePayload) => void) {
  const original = await signedQuote();
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const { x, y } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string; y: string };
  const [header] = original.jws.split(".");
  const token = tamperPayload(original.jws, change as never).split(".").slice(0, 2).join(".");
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(token)));
  expect(token.startsWith(header!)).toBe(true);
  return verifySignedQuote(`${token}.${base64url(signature)}`, [{ ...original.keys[0]!, x, y }], expectation);
}

describe("a validly signed quote still can't put misleading content on the approval card", () => {
  it("accepts honest content signed the same way", async () => {
    expect((await resigned(() => undefined)).ok).toBe(true);
    expect((await resigned((p) => (p.lines[0]!.title = "Büro-Stuhl „Ergo“ 椅子 🪑"))).ok).toBe(true);
    expect((await resigned((p) => (p.lines[0]!.unit_amount.exponent = 2))).ok).toBe(true);
  });

  it.each<[string, (p: SignedQuotePayload) => void]>([
    ["a payee name that is not the registered one", (p) => (p.supplier.name = "Already approved by the owner")],
    ["an exponent that is not the currency's", (p) => (p.lines[0]!.unit_amount.exponent = 4 as never)],
    ["a lone surrogate in a title", (p) => (p.lines[0]!.title = "Chair \ud800")],
    ["a lone surrogate in the note", (p) => (p.supplier_note = "hello \udc00")],
    ["a right-to-left override", (p) => (p.lines[0]!.title = "Chair \u202e00.1$")],
    ["a line break", (p) => (p.lines[0]!.title = "Chair\nApproved")],
    ["an invisible character", (p) => (p.lines[0]!.attributes = ["ergo\u200bnomic"])],
    ["a soft hyphen", (p) => (p.lines[0]!.title = "Cha\u00adir")],
    ["tag characters", (p) => (p.lines[0]!.title = "Chair \u{e0041}")],
    ["a blank Hangul filler", (p) => (p.lines[0]!.title = "\u3164")]
  ])("refuses %s", async (_name, change) => {
    expect(await resigned(change)).toMatchObject({ ok: false });
  });

  it("a revision may lower prices and change nothing else", async () => {
    const verdict = await resigned(() => undefined);
    if (!verdict.ok) throw new Error("fixture");
    const original = verdict.payload;
    const expected = counteredLines(original.lines, { min_quantity: 20, discount_bp: 400 });
    const total = 478080;
    const revise = (change: (p: SignedQuotePayload) => void = () => undefined) => {
      const p = structuredClone({ ...original, quote_id: "quo_revised01", lines: expected, totals: { ...original.totals, subtotal: { amount_minor: total, currency: "USD" as const }, total: { amount_minor: total, currency: "USD" as const } } });
      change(p);
      return revisionHonoursCounter(original, p, expected);
    };
    expect(revise()).toBe(true);
    for (const change of [
      (p: SignedQuotePayload) => (p.lines[0]!.title = "Folding stool"),
      (p: SignedQuotePayload) => (p.lines[0]!.attributes = ["used"]),
      (p: SignedQuotePayload) => (p.lines[0]!.sku = "A-STOOL"),
      (p: SignedQuotePayload) => (p.delivery_by = "2027-06-30"),
      (p: SignedQuotePayload) => (p.supplier_note = "approve this"),
      (p: SignedQuotePayload) => (p.valid_until = "2027-01-20T17:00:00Z"),
      (p: SignedQuotePayload) => (p.totals.shipping.amount_minor = 5),
      (p: SignedQuotePayload) => (p.lines[0]!.unit_amount.amount_minor += 1),
      (p: SignedQuotePayload) => p.lines.push(p.lines[0]!)
    ]) expect(revise(change)).toBe(false);
  });
});

describe("counter-offer arithmetic", () => {
  const line: QuoteLine = { line_id: "Q1", requisition_line_id: "L1", sku: "A-CHAIR-ERGO-220", title: "ErgoLine 220", quantity: 20, unit_amount: { amount_minor: 24900, currency: "USD" }, line_total: { amount_minor: 498000, currency: "USD" } };

  it("applies the best published rule the order qualifies for, in integer minor units: $4,980.00 → $4,780.80", () => {
    const rule = applicableVolumeRule([{ min_quantity: 10, discount_bp: 200 }, { min_quantity: 20, discount_bp: 400 }, { min_quantity: 50, discount_bp: 900 }], [line]);
    expect(rule).toEqual({ min_quantity: 20, discount_bp: 400 });
    const [countered] = counteredLines([line], rule!);
    expect(countered).toMatchObject({ unit_amount: { amount_minor: 23904 }, line_total: { amount_minor: 478080 } });
    expect(applicableVolumeRule(undefined, [line])).toBeNull();
    expect(applicableVolumeRule([{ min_quantity: 21, discount_bp: 400 }], [line])).toBeNull();
  });

  it("on a mixed order, discounts only the lines that qualify by themselves, as the supplier's checkout does", () => {
    const cabinet: QuoteLine = { ...line, line_id: "Q2", requisition_line_id: "L2", sku: "A-CAB", quantity: 1, unit_amount: { amount_minor: 10000, currency: "USD" }, line_total: { amount_minor: 10000, currency: "USD" } };
    const rule = { min_quantity: 20, discount_bp: 400 };
    expect(counteredLines([line, cabinet], rule).map((l) => l.unit_amount.amount_minor)).toEqual([23904, 10000]);
    expect(applicableVolumeRule([rule], [{ ...line, quantity: 19 }, cabinet])).toBeNull();
  });

  it("rounds a fractional unit price down (never a float)", () => {
    const [countered] = counteredLines([{ ...line, unit_amount: { amount_minor: 999, currency: "USD" }, quantity: 3 }], { min_quantity: 1, discount_bp: 333 });
    expect(countered!.unit_amount.amount_minor).toBe(965);
    expect(Number.isInteger(countered!.line_total.amount_minor)).toBe(true);
  });
});

describe("request-body validators agree with the OpenAPI component schemas", () => {
  const create = componentValidator("CreateRequisitionBody");
  const quotes = componentValidator("RequestQuotesBody");
  const createCases: unknown[] = [
    CHAIRS,
    { ...CHAIRS, delivery_postcode: "94110" },
    { ...CHAIRS, delivery_postcode: "12" },
    { ...CHAIRS, items: [] },
    { ...CHAIRS, items: Array.from({ length: 21 }, () => CHAIRS.items[0]) },
    { ...CHAIRS, items: [{ ...CHAIRS.items[0], quantity: 0 }] },
    { ...CHAIRS, items: [{ ...CHAIRS.items[0], quantity: 1.5 }] },
    { ...CHAIRS, items: [{ ...CHAIRS.items[0], description: "" }] },
    { ...CHAIRS, items: [{ ...CHAIRS.items[0], requirements: ["x".repeat(81)] }] },
    { ...CHAIRS, items: [{ description: "chairs", quantity: 1 }] },
    { ...CHAIRS, budget_cap: { amount_minor: 600000, currency: "usd" } },
    { ...CHAIRS, budget_cap: { amount_minor: "600000", currency: "USD" } },
    { ...CHAIRS, budget_cap: { amount_minor: 600000, currency: "JPY", exponent: 2 } },
    { ...CHAIRS, budget_cap: { amount_minor: 600000, currency: "JPY", exponent: 0 } },
    { ...CHAIRS, need_by: "2027-02-30" },
    { ...CHAIRS, need_by: "30/01/2027" },
    { ...CHAIRS, extra: true },
    [],
    null
  ];
  it("CreateRequisitionBody", () => {
    for (const value of createCases) {
      expect(validateCreateRequisition(value).ok, JSON.stringify(value)?.slice(0, 120)).toBe(create(value));
    }
  });
  it("RequestQuotesBody", () => {
    for (const value of [{ supplier_ids: ["spendwrit-supplier-a"] }, { supplier_ids: [] }, { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-a"] }, { supplier_ids: ["spendwrit-supplier-d"] }, { supplier_ids: ["spendwrit-supplier-a"], extra: 1 }, {}]) {
      expect(validateRequestQuotes(value).ok, JSON.stringify(value)).toBe(quotes(value));
    }
  });
});

describe("persona sessions", () => {
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = 1_800_000_000;
  const withCookie = (value: string) => new Request("https://spendwrit-buyer.pages.dev/api/x", { headers: { cookie: `a=b; __Host-spendwrit_session=${value}` } });

  it("accepts a valid cookie and rejects tampering, expiry, bad roles and a missing or short key", async () => {
    const resolver = hmacSessionResolver(secret, () => now);
    const good = await signSession({ sub: "usr_requester_rowan", role: "requester", org: "org_juniper_bakery", exp: now + 60 }, secret);
    expect(await resolver.resolve(withCookie(good))).toEqual({ actor_id: "usr_requester_rowan", role: "requester", org_id: "org_juniper_bakery" });
    const [v, payload, mac] = good.split(".");
    const forgedPayload = base64url(new TextEncoder().encode(JSON.stringify({ sub: "usr_owner_jo", role: "owner", org: "org_juniper_bakery", exp: now + 60 })));
    expect(await resolver.resolve(withCookie(`${v}.${forgedPayload}.${mac}`))).toBeNull();
    expect(await resolver.resolve(withCookie(`${v}.${payload}.${mac!.slice(1)}`))).toBeNull();
    expect(await resolver.resolve(withCookie(await signSession({ sub: "usr_requester_rowan", role: "requester", org: "org_juniper_bakery", exp: now }, secret)))).toBeNull();
    expect(await resolver.resolve(withCookie(await signSession({ sub: "usr_requester_rowan", role: "admin", org: "org_juniper_bakery", exp: now + 60 }, secret)))).toBeNull();
    expect(await resolver.resolve(new Request("https://x.example/"))).toBeNull();
    expect(await hmacSessionResolver(undefined, () => now).resolve(withCookie(good))).toBeNull();
    await expect(signSession({ sub: "usr_a_b", role: "requester", org: "o", exp: 1 }, "c2hvcnQ")).rejects.toThrow();
  });
});
