import type { QuoteRequest, SignedQuote } from "@spendwrit/contracts";
import { b64uDecode, canonicalize, sha256B64u } from "@spendwrit/mandates";
import { describe, expect, it } from "vitest";
import { CONFIGS, type ConfigLetter } from "./configs.js";
import { buildSignedQuote, parseQuoteRequest, QUOTE_TYP, QuoteRequestError } from "./quotes.js";
import { golden, harness, idQueue, makeSigner, schemaErrors, T } from "./test-support.js";

/** The golden quote request body, re-addressed to supplier `letter`. */
function requestFor(letter: ConfigLetter): QuoteRequest["body"] {
  const body = structuredClone(golden<QuoteRequest>("quote-request/chairs-supplier-a.json").body);
  body.supplier = { merchant_id: CONFIGS[letter].supplier.merchant_id, origin: CONFIGS[letter].supplier.origin };
  body.quote_request_id = `qrq_chairs_${letter}_0001`;
  return body;
}

async function verifyJws(jws: string, publicJwk: JsonWebKey): Promise<boolean> {
  const [h, p, s] = jws.split(".");
  const key = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(b64uDecode(s!)), new TextEncoder().encode(`${h}.${p}`));
}

describe("signed quotes", () => {
  for (const letter of ["a", "b"] as const) {
    it(`Supplier ${letter.toUpperCase()} reproduces the golden quote payload and signs it (ES256 over JCS)`, async () => {
      const signer = await makeSigner(letter);
      const quote = await buildSignedQuote(parseQuoteRequest(requestFor(letter), CONFIGS[letter]), { config: CONFIGS[letter], signer, misbehaviour: new Set(), now: T.quoteIssued, newId: idQueue({ quo: [`quo_chairs_${letter}_0001`] }) });
      const expected = golden<SignedQuote>(`signed-quote/chairs-supplier-${letter}.json`);
      expect(quote.payload).toEqual(expected.payload);
      expect(quote.protected_header).toEqual({ alg: "ES256", kid: signer.kid, typ: QUOTE_TYP });
      expect(schemaErrors("signed-quote", quote)).toEqual([]);
      // The token is header.JCS(payload).signature and verifies against the supplier's public key.
      const [h, p] = quote.jws.split(".");
      expect(JSON.parse(new TextDecoder().decode(b64uDecode(h!)))).toEqual(quote.protected_header);
      expect(new TextDecoder().decode(b64uDecode(p!))).toBe(canonicalize(quote.payload));
      expect(await verifyJws(quote.jws, signer.publicJwk as JsonWebKey)).toBe(true);
      expect(quote.quote_hash).toBe(await sha256B64u(quote.jws));
    });
  }

  it("Supplier C quotes its own chair at list price (20 × 27100), labelled synthetic", async () => {
    const h = await harness("c", { now: T.quoteIssued });
    const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(requestFor("c")) });
    expect(response.status).toBe(200);
    const quote = (await response.json()) as SignedQuote;
    expect(quote.payload.lines.map((l) => [l.sku, l.quantity, l.unit_amount.amount_minor])).toEqual([["C-CHAIR-ERGO-STD", 20, 27100]]);
    expect(quote.payload.totals.total).toEqual({ amount_minor: 542000, currency: "USD" });
    expect(quote.payload.synthetic).toBe(true);
    expect(schemaErrors("signed-quote", quote)).toEqual([]);
  });

  it("leaves out lines the supplier does not sell and refuses a request it can't quote at all", async () => {
    const body = requestFor("a");
    body.items = [...body.items, { line_id: "L2", description: "Bread flour, 25 kg sack", quantity: 4, requirements: ["bread flour"] }];
    const quote = await buildSignedQuote(body, { config: CONFIGS.a, signer: await makeSigner("a"), misbehaviour: new Set(), now: T.quoteIssued, newId: idQueue() });
    expect(quote.payload.lines.map((l) => l.requisition_line_id)).toEqual(["L1"]);
    body.items = [body.items[1]!];
    await expect(buildSignedQuote(body, { config: CONFIGS.a, signer: await makeSigner("a"), misbehaviour: new Set(), now: T.quoteIssued, newId: idQueue() })).rejects.toThrow(QuoteRequestError);
  });

  it("refuses malformed or misaddressed requests (422, QUOTE_REQUEST_DENIED)", async () => {
    const bad: [string, (b: Record<string, unknown>) => void][] = [
      ["another supplier", (b) => ((b.supplier as Record<string, unknown>).merchant_id = "spendwrit-supplier-b")],
      ["look-alike origin", (b) => ((b.supplier as Record<string, unknown>).origin = "https://spendwrit-supplier-a.pages.dev.evil.example")],
      ["other currency", (b) => (b.currency = "EUR")],
      ["float quantity", (b) => ((b.items as Record<string, unknown>[])[0]!.quantity = 20.5)],
      ["no items", (b) => (b.items = [])],
      ["contract version", (b) => (b.contract_version = "2.0.0")],
      ["request id", (b) => (b.request_id = "not-a-uuid")]
    ];
    const h = await harness("a");
    for (const [what, mutate] of bad) {
      const body = requestFor("a") as unknown as Record<string, unknown>;
      mutate(body);
      expect(() => parseQuoteRequest(body, CONFIGS.a), what).toThrow(QuoteRequestError);
      const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(body) });
      expect(response.status, what).toBe(422);
      const problem = (await response.json()) as Record<string, unknown>;
      expect(problem.reason_code).toBe("QUOTE_REQUEST_DENIED");
      expect(schemaErrors("api-error", problem)).toEqual([]);
    }
  });

  it("denies an unsigned quote request (RFC 9421 admission on by default)", async () => {
    const h = await harness("a", { admission: "" });
    const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(requestFor("a")) });
    expect(response.status).toBe(401);
    const problem = (await response.json()) as Record<string, unknown>;
    expect(problem.reason_code).toBe("QUOTE_REQUEST_DENIED");
    expect(problem.type).toBe("https://spendwrit.dev/problems/admission-signature-missing");
    expect(schemaErrors("api-error", problem)).toEqual([]);
  });

  it("issues a quote for a request the buyer signed (RFC 9421, Web Bot Auth)", async () => {
    const h = await harness("a", { admission: "", now: T.quoteIssued });
    const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(requestFor("a")), sign: true });
    expect(response.status).toBe(200);
    expect(schemaErrors("signed-quote", await response.json())).toEqual([]);
  });

  it("denies a signed quote request whose body names another buyer origin", async () => {
    const h = await harness("a", { admission: "", now: T.quoteIssued });
    const body = requestFor("a");
    body.buyer.origin = "https://spendwrit-buyer-evil.pages.dev" as typeof body.buyer.origin;
    const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(body), sign: true });
    expect(response.status).toBe(401);
    expect(((await response.json()) as Record<string, unknown>).type).toBe("https://spendwrit.dev/problems/admission-signature-agent-untrusted");
  });
});
