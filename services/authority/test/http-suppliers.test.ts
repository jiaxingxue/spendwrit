/**
 * The HTTP supplier client against the real Supplier Kit handlers, in process: signed requests, real
 * RFC 9421 admission, real signed quotes. Synthetic data only; every key is made here.
 */
import type { HttpsOrigin } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { admissionFor } from "../../supplier-kit/src/admission.js";
import type { ConfigLetter } from "../../supplier-kit/src/configs.js";
import { signerFromJwk, type SupplierSigner } from "../../supplier-kit/src/keys.js";
import { newPreviewQuoteKey } from "../../supplier-kit/src/preview.js";
import { route } from "../../supplier-kit/src/router.js";
import { harness as supplierHarness, makeWbaKey, MockDirectoryHost } from "../../supplier-kit/src/test-support.js";
import { KeyDirectoryCache } from "../../supplier-kit/src/web-bot-auth/directory.js";
import { HttpSupplierClient, MAX_REPLY_BYTES, SupplierKeyCache } from "../src/http-suppliers.js";
import { isKeyDirectory, keyDirectory } from "../src/key-directory.js";
import { supplierTransport } from "../src/preview-origin.js";
import { AGENTFACTS_PATH } from "../src/agentfacts.js";
import { SUPPLIER_KEY_PINS, type SupplierKeyPins } from "../src/supplier-keys.js";
import { SigningKeys } from "../src/signing-keys.js";
import { SUPPLIER_DIRECTORY, type SupplierReply } from "../src/suppliers.js";
import { CHAIRS, harness, requestId, T0 } from "./harness.js";
import { migratedDb } from "./sqlite-d1.js";

const BUYER: HttpsOrigin = "https://spendwrit-buyer.pages.dev";
const A = SUPPLIER_DIRECTORY["spendwrit-supplier-a"];
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
type Send = (url: string, init: RequestInit) => Promise<Response>;

/** Three real suppliers that trust `BUYER`'s published key, and a client. `wire` may interfere with a request. */
async function rig(options: { wire?: (send: Send, url: string, init: RequestInit) => Promise<Response>; agent?: HttpsOrigin; wrongKey?: boolean; pins?: SupplierKeyPins | null; factsAge?: number; counterKey?: SupplierSigner } = {}) {
  const published = await makeWbaKey();
  const key = options.wrongKey ? await makeWbaKey() : published;
  const calls: string[] = [];
  const now = () => Math.floor(T0 / 1000);
  const routes = await Promise.all(
    (["a", "b", "c"] as const).map(async (letter: ConfigLetter) => {
      const kit = await supplierHarness(letter, { now: now() });
      const host = new MockDirectoryHost([published.publicJwk]);
      const deps = { ...kit.deps, admission: admissionFor(undefined, { trustedAgents: [BUYER], directory: new KeyDirectoryCache(host.fetch, now), nonces: kit.deps.store, now }) };
      // Supplier A may date its AgentFacts `factsAge` seconds back, or sign its counter-offer with another key.
      const send: Send = (url, init) => {
        if (letter === "a" && options.factsAge !== undefined && url.endsWith(AGENTFACTS_PATH)) return route({ ...deps, now: () => now() - options.factsAge! }, new Request(url, init));
        if (letter === "a" && options.counterKey && url.endsWith("/counter")) return route({ ...deps, signer: options.counterKey }, new Request(url, init));
        if (letter === "a" && options.counterKey && url.endsWith("/jwks.json")) return Promise.resolve(Response.json({ keys: [deps.signer.publicJwk, options.counterKey.publicJwk] }));
        return route(deps, new Request(url, init));
      };
      const supplier = SUPPLIER_DIRECTORY[`spendwrit-supplier-${letter}`];
      return {
        supplier,
        origin: supplier.origin,
        fetch: (url: string, init: RequestInit) => {
          calls.push(`${init.method} ${url}`);
          return options.wire ? options.wire(send, url, init) : send(url, init);
        }
      };
    })
  );
  const client = new HttpSupplierClient({ routes, key, agent: options.agent ?? BUYER, now: () => T0, keyCache: new SupplierKeyCache(), pins: options.pins ?? null, readAttemptMs: 100 });
  const isPayout = (c: string) => c.endsWith("/api/payout-details");
  const posts = () => calls.filter((c) => c.startsWith("POST") && !isPayout(c));
  return { client, calls, posts, payoutReads: () => calls.filter(isPayout) };
}

function body(origin: HttpsOrigin = BUYER) {
  return { quote_request_id: "qrq_test0001", request_id: "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d", requisition_id: "req_test0001", buyer: { org_id: "org_juniper_bakery", origin }, supplier: { merchant_id: A.merchant_id, origin: A.origin }, items: [{ line_id: "L1", ...CHAIRS.items[0]! }], currency: "USD" as const, need_by: "2027-01-30", reply_by: "2027-01-13T17:05:00Z", contract_version: "1.0.0" as const };
}
const ask = (client: HttpSupplierClient, b = body(), signal = new AbortController().signal): Promise<SupplierReply> => client.requestQuote(A, b, signal);

async function round(client: HttpSupplierClient, supplierTimeoutMs = 5000) {
  const h = harness({ suppliers: client, supplierTimeoutMs });
  const created = await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS });
  const requisition_id = created.json!.requisition_id as string;
  const key = requestId();
  expect((await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key, body: ALL })).status).toBe(202);
  await h.settle();
  const status = (await h.call("GET", `/api/requests/${key}/status`)).json!;
  const award = (await h.store.getAward(requisition_id)) as Record<string, unknown> | null;
  return { h, status, award, key, requisition_id };
}

describe("a quote round over signed HTTP", () => {
  it("gets three verified quotes, counters Supplier A once and awards it at $4,780.80", async () => {
    const { client, posts, payoutReads } = await rig();
    const { h, status, award } = await round(client);
    expect(status).toMatchObject({ state: "pending_approval", outcome: "NEEDS_MANAGER" });
    expect(award).toMatchObject({
      supplier: { merchant_id: A.merchant_id, origin: A.origin },
      total: { amount_minor: 478080, currency: "USD" },
      negotiation: { rounds: 1, counter_applied: true, quoted_total: { amount_minor: 498000 }, final_total: { amount_minor: 478080 } }
    });
    expect((award!.lines as { sku: string }[])[0]!.sku).toBe("A-CHAIR-ERGO-220");
    expect((award!.considered as { compliant: boolean; total: { amount_minor: number } }[]).map((c) => [c.compliant, c.total.amount_minor]).sort()).toEqual([[true, 478080], [true, 524000], [true, 542000]].sort());
    // One quote request each and one counter: B publishes no rule, C's starts at 50 units.
    expect(posts().sort()).toEqual([`POST ${A.origin}/api/quotes`, `POST ${A.origin}/api/quotes/counter`, `POST ${SUPPLIER_DIRECTORY["spendwrit-supplier-b"].origin}/api/quotes`, `POST ${SUPPLIER_DIRECTORY["spendwrit-supplier-c"].origin}/api/quotes`].sort());
    expect(payoutReads().sort()).toEqual(Object.values(SUPPLIER_DIRECTORY).map((s) => `POST ${s.origin}/api/payout-details`).sort());
    expect(await h.count("quotes")).toBe(3);
  });

  it("a supplier that never answers leaves the round outcome_unknown, asked once, and a replay sends nothing", async () => {
    const { client, posts } = await rig({ wire: (send, url, init) => (url.includes("supplier-c") ? new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))) : send(url, init)) });
    const { h, status, award, key, requisition_id } = await round(client, 300);
    expect(status).toMatchObject({ state: "outcome_unknown", reason_codes: ["OUTCOME_UNKNOWN"] });
    expect(award).toBeNull();
    const sent = posts().length;
    expect(posts().filter((c) => c.includes("supplier-c"))).toHaveLength(1);
    expect((await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key, body: ALL })).json).toMatchObject({ replayed: true });
    await h.settle();
    expect(posts()).toHaveLength(sent);
  });

  it("a quote altered on the way fails verification and is not awarded", async () => {
    const { client } = await rig({
      wire: async (send, url, init) => {
        const response = await send(url, init);
        if (!url.endsWith("supplier-a.pages.dev/api/quotes")) return response;
        const quote = (await response.json()) as { jws: string };
        const [h, p, s] = quote.jws.split(".") as [string, string, string];
        const cheaper = btoa(atob(p.replace(/-/g, "+").replace(/_/g, "/")).replaceAll("498000", "098000")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        expect(cheaper).not.toBe(p);
        return Response.json({ ...quote, jws: `${h}.${cheaper}.${s}` });
      }
    });
    const { h, award } = await round(client);
    expect((award?.supplier as { merchant_id: string } | undefined)?.merchant_id).not.toBe(A.merchant_id);
    const row = await h.d1.prepare("SELECT compliant, reason_codes FROM quotes WHERE merchant_id = ?").bind(A.merchant_id).first<{ compliant: number; reason_codes: string }>();
    expect(row).toEqual({ compliant: 0, reason_codes: JSON.stringify(["QUOTE_SIGNATURE_INVALID"]) });
  });
});

describe("each supplier's signed AgentFacts", () => {
  const row = async (h: Awaited<ReturnType<typeof round>>["h"], merchant_id: string = A.merchant_id) =>
    (await h.d1.prepare("SELECT compliant, reason_codes, identity_check, agentfacts_jws FROM quotes WHERE merchant_id = ?").bind(merchant_id).first<{ compliant: number; reason_codes: string; identity_check: string | null; agentfacts_jws: string | null }>())!;
  /** Changes what Supplier A's site answers for its AgentFacts. */
  const forA = (change: (send: () => Promise<Response>, tries: number, signal: AbortSignal) => Promise<Response>) => {
    let tries = 0;
    return (send: Send, url: string, init: RequestInit) => (url === `${A.origin}${AGENTFACTS_PATH}` ? change(() => send(url, init), ++tries, init.signal!) : send(url, init));
  };
  const facts = (calls: string[]) => calls.filter((c) => c === `GET ${A.origin}${AGENTFACTS_PATH}`).length;
  /** Supplier A is out, and the others go on: two quotes are too few for this amount. */
  async function rejected(client: HttpSupplierClient, reason: string) {
    const { h, award, key } = await round(client);
    expect(await row(h)).toMatchObject({ compliant: 0, identity_check: reason });
    expect(JSON.parse((await row(h)).reason_codes)).toContain("VENDOR_AGENTFACTS_INVALID");
    expect(JSON.parse((await row(h)).reason_codes)).not.toContain("VENDOR_VERIFIED");
    expect(await row(h, "spendwrit-supplier-b")).toMatchObject({ compliant: 1, identity_check: "valid" });
    expect((award?.supplier as { merchant_id: string } | undefined)?.merchant_id).not.toBe(A.merchant_id);
    const summary = (await h.call("GET", `/api/requests/${key}/purchase`)).json as { quotes: { supplier: { merchant_id: string }; status: string; identity_check?: string }[] };
    expect(summary.quotes.find((q) => q.supplier.merchant_id === A.merchant_id)).toMatchObject({ status: "excluded", identity_check: reason });
    const receipt = h.receipts.forRequest(key).find((r) => r.event === "quote_received" && r.checks.some((c) => c.check.startsWith("agentfacts.") && c.result === "fail"));
    expect(receipt?.checks).toContainEqual({ check: { unreadable: "agentfacts.read", bad_signature: "agentfacts.signature", expired: "agentfacts.valid_until", wrong_details: "agentfacts.details" }[reason], result: "fail", reason_code: "VENDOR_AGENTFACTS_INVALID" });
  }

  it("is read once, checked and recorded for each quote", async () => {
    const { client, calls } = await rig();
    const { h, key } = await round(client);
    for (const id of ALL.supplier_ids) expect(await row(h, id)).toMatchObject({ compliant: 1, identity_check: "valid", agentfacts_jws: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/) });
    expect(facts(calls)).toBe(1);
    const received = h.receipts.forRequest(key).filter((r) => r.event === "quote_received");
    expect(received).toHaveLength(3);
    for (const r of received) expect(r.checks.filter((c) => c.check.startsWith("agentfacts.")).map((c) => [c.check, c.result])).toEqual([["agentfacts.read", "pass"], ["agentfacts.signature", "pass"], ["agentfacts.details", "pass"], ["agentfacts.valid_until", "pass"]]);
  });
  it("is read a second time when the first try fails or is slow, and the purchase goes on", async () => {
    for (const first of [async () => new Response("busy", { status: 503 }), async () => Response.json({ hello: 1 }), () => new Promise<Response>(() => {})]) {
      const { client, calls } = await rig({ wire: forA((send, tries) => (tries === 1 ? first() : send())) });
      const { status } = await round(client);
      expect(status).toMatchObject({ state: "pending_approval" });
      expect(facts(calls)).toBe(2);
    }
  });
  it("rejects the quote when it is missing or never answers, after exactly two tries", async () => {
    for (const answer of [async () => new Response("not found", { status: 404 }), () => new Promise<Response>(() => {})]) {
      const { client, calls } = await rig({ wire: forA(answer) });
      await rejected(client, "unreadable");
      expect(facts(calls)).toBe(2);
    }
  });
  it("rejects the quote when the signature is bad, and doesn't ask again", async () => {
    const { client, calls } = await rig({
      wire: forA(async (send) => {
        const { jws } = (await (await send()).json()) as { jws: string };
        const [h, p, s] = jws.split(".") as [string, string, string];
        return Response.json({ jws: `${h}.${p}.${s.startsWith("A") ? "B" : "A"}${s.slice(1)}` });
      })
    });
    await rejected(client, "bad_signature");
    expect(facts(calls)).toBe(1);
  });
  it("rejects the quote when the file has expired, or is dated in the future", async () => {
    await rejected((await rig({ factsAge: 86_400 })).client, "expired");
    await rejected((await rig({ factsAge: -3600 })).client, "wrong_details");
  });
  it("doesn't take a counter-offer signed with another key than the quote, even one the supplier publishes", async () => {
    const { h, award } = await round((await rig({ counterKey: await signerFromJwk(await newPreviewQuoteKey("a")) })).client);
    expect(award).toMatchObject({ supplier: { merchant_id: A.merchant_id }, total: { amount_minor: 498000 }, negotiation: { counter_applied: false } });
    expect(await row(h)).toMatchObject({ compliant: 1, identity_check: "valid" });
  });
  it("rejects a quote token offered as AgentFacts, though its signature is good", async () => {
    let quote = "";
    const { client } = await rig({
      wire: async (send, url, init) => {
        if (url === `${A.origin}${AGENTFACTS_PATH}`) {
          for (let i = 0; i < 50 && !quote; i++) await new Promise((r) => setTimeout(r, 1));
          return Response.json({ jws: quote });
        }
        const response = await send(url, init);
        if (url === `${A.origin}/api/quotes`) quote = ((await response.clone().json()) as { jws: string }).jws;
        return response;
      }
    });
    await rejected(client, "bad_signature");
  });
  it("rejects another supplier's AgentFacts", async () => {
    const other = await (await rig()).client.agentFacts(SUPPLIER_DIRECTORY["spendwrit-supplier-b"]);
    const { client } = await rig({ wire: forA(async () => Response.json({ jws: other })) });
    await rejected(client, "bad_signature");
  });
  it("stops the purchase when no supplier's file can be read, and says what was wrong", async () => {
    const { client } = await rig({ wire: async (send, url, init) => (url.endsWith(AGENTFACTS_PATH) ? new Response(null, { status: 500 }) : send(url, init)) });
    const { status, award } = await round(client);
    expect(status).toMatchObject({ state: "blocked", outcome: "BLOCK", reason_codes: ["QUOTES_INSUFFICIENT"] });
    expect(award).toBeNull();
  });
  it("in production trusts only the fixed keys: a key swapped on the supplier's site gets nowhere", async () => {
    const { client, calls } = await rig({ pins: SUPPLIER_KEY_PINS });
    const { h, award } = await round(client);
    expect(calls.some((c) => c.endsWith("/jwks.json"))).toBe(false);
    expect(award).toBeNull();
    expect(JSON.parse((await row(h)).reason_codes)).toEqual(["QUOTE_SIGNATURE_INVALID"]);
    expect(await row(h)).toMatchObject({ identity_check: null });
  });
});

describe("what the supplier's admission refuses", () => {
  it("a buyer it does not trust", async () => {
    const { client } = await rig({ agent: "https://someone-else.pages.dev" });
    expect(await ask(client, body("https://someone-else.pages.dev"))).toEqual({ kind: "denied", detail: "the supplier refused with HTTP 401" });
  });
  it("a key the buyer does not publish", async () => {
    const { client } = await rig({ wrongKey: true });
    expect(await ask(client)).toEqual({ kind: "denied", detail: "the supplier refused with HTTP 401" });
  });
  it("a body changed after signing, and a body that names another buyer than the signature", async () => {
    const { client } = await rig({ wire: (send, url, init) => send(url, { ...init, body: (init.body as string).replace('"quantity":20', '"quantity":21') }) });
    expect(await ask(client)).toMatchObject({ kind: "denied" });
    const honest = await rig();
    expect(await ask(honest.client, body("https://someone-else.pages.dev"))).toMatchObject({ kind: "denied" });
    expect(await ask(honest.client)).toMatchObject({ kind: "quote" });
  });
  it("the same signed request twice", async () => {
    let second: Response | undefined;
    const { client } = await rig({
      wire: async (send, url, init) => {
        const first = await send(url, init);
        second = await send(url, init);
        return first;
      }
    });
    expect(await ask(client)).toMatchObject({ kind: "quote" });
    expect(second!.status).toBe(401);
  });
});

describe("the counter-offer at the supplier", () => {
  const offer = (quote_jws: string, unit: number, rule = { min_quantity: 20, discount_bp: 400 }) => ({ quote_request_id: "qrq_test0001", request_id: body().request_id, quote_id: "quo_x0001", quote_hash: "x", quote_jws, rule, lines: [{ line_id: "Q1", unit_amount: { amount_minor: unit, currency: "USD" as const } }] as never });
  const signal = new AbortController().signal;

  it("accepts its own published rule only, on its own quote only", async () => {
    const { client } = await rig();
    const quote = await ask(client);
    if (quote.kind !== "quote") throw new Error(quote.detail);
    expect(await client.counterOffer(A, offer(quote.jws, 23904), signal)).toMatchObject({ kind: "quote" });
    const other = await (await rig()).client.requestQuote(A, body(), signal);
    if (other.kind !== "quote") throw new Error(other.detail);
    for (const [label, bad] of [
      ["below the rule's price", offer(quote.jws, 23903)],
      ["a rule it does not publish", offer(quote.jws, 23904, { min_quantity: 1, discount_bp: 400 })],
      ["a quote another key signed", offer(other.jws, 23904)],
      ["another request", { ...offer(quote.jws, 23904), request_id: requestId() }]
    ] as const) expect(await client.counterOffer(A, bad, signal), label).toEqual({ kind: "denied", detail: "the supplier refused with HTTP 422" });
  });
});

describe("what the client accepts", () => {
  const answering = (make: () => Response | Promise<Response>) => rig({ wire: async () => make() });

  it("does not follow a redirect", async () => {
    let init: RequestInit | undefined;
    const { client, posts } = await rig({ wire: async (_send, _url, i) => ((init = i), new Response(null, { status: 307, headers: { location: "https://elsewhere.example/api/quotes" } })) });
    expect(await ask(client)).toEqual({ kind: "denied", detail: "the supplier refused with HTTP 307" });
    expect(init!.redirect).toBe("manual");
    expect(posts()).toHaveLength(1);
  });
  it("refuses an oversized answer without reading it all", async () => {
    let pulled = 0;
    const { client } = await answering(() => new Response(new ReadableStream({ pull: (c) => void ((pulled += 65536), c.enqueue(new Uint8Array(65536))) })));
    expect(await ask(client)).toEqual({ kind: "denied", detail: "the supplier's answer is too large" });
    expect(pulled).toBeLessThan(MAX_REPLY_BYTES + 4 * 65536);
  });
  it("tells a refusal from an unclear outcome, and never sends twice", async () => {
    for (const [make, kind] of [
      [() => new Response("<html>"), "denied"],
      [() => Response.json({ jws: 1 }), "denied"],
      [() => new Response("no", { status: 404 }), "denied"],
      [() => new Response(JSON.stringify({ type: "https://spendwrit.dev/problems/supplier-kit-not-connected-yet" }), { status: 503 }), "denied"],
      [() => new Response("busy", { status: 503 }), "unknown"],
      [() => new Response("oops", { status: 500 }), "unknown"],
      [() => Promise.reject(new Error("reset")), "unknown"],
      [() => new Response(new ReadableStream({ start: (c) => c.error(new Error("cut off")) })), "unknown"]
    ] as const) {
      const { client, posts } = await answering(make);
      expect((await ask(client)).kind).toBe(kind);
      expect(posts()).toHaveLength(1);
    }
  });
  it("sends nothing after the deadline, or to a supplier outside its list", async () => {
    const { client, calls } = await rig();
    expect(await ask(client, body(), AbortSignal.abort())).toMatchObject({ kind: "unknown" });
    expect(await client.requestQuote({ ...A, origin: "https://evil.example" }, body(), new AbortController().signal)).toMatchObject({ kind: "denied" });
    expect(await client.requestQuote({ ...A, merchant_id: "spendwrit-supplier-z" }, body(), new AbortController().signal)).toMatchObject({ kind: "denied" });
    expect(await client.keys("spendwrit-supplier-z")).toEqual([]);
    expect(calls).toEqual([]);
  });
  it("reads a supplier's public keys once, and trusts none it cannot read", async () => {
    const { client, calls } = await rig();
    const keys = await client.keys(A.merchant_id);
    expect(await client.keys(A.merchant_id)).toBe(keys);
    expect(calls).toEqual([`GET ${A.origin}/.well-known/jwks.json`]);
    for (const make of [() => new Response("no", { status: 404 }), () => Response.json({ keys: [] }), () => Response.json({ keys: [{ kty: "EC", crv: "P-256", kid: "k", x: "x", y: "y", d: "d" }] }), () => Response.redirect("https://elsewhere.example/", 302)]) {
      await expect((await answering(make)).client.keys(A.merchant_id)).rejects.toThrow(/no usable key set/);
    }
  });
});

describe("where a deployment sends supplier requests", () => {
  const preview = "https://spendwrit-pv-buyer.pages.dev";
  it("production uses the supplier's own origin; a preview only its own PR's supplier", () => {
    expect(supplierTransport(A, BUYER, null, "production")).toBe(A.origin);
    expect(supplierTransport(A, preview, 16, "preview")).toBe("https://pr-16.spendwrit-pv-supplier-a.pages.dev");
    expect(supplierTransport(A, preview, null, "preview")).toBeNull();
    expect(supplierTransport(A, preview, 16, "local")).toBeNull();
    expect(supplierTransport(A, preview, 16, undefined)).toBeNull();
  });
});

describe("the key directory", () => {
  const request = new Request(`${BUYER}/.well-known/http-message-signatures-directory`);
  it("lists the preview's public key only, and is 404 in production", async () => {
    const d1 = migratedDb();
    const keys = new SigningKeys({ DEPLOYMENT: "preview" }, d1);
    expect(isKeyDirectory(request)).toBe(true);
    const response = await keyDirectory(request, keys);
    expect(response.headers.get("content-type")).toBe("application/http-message-signatures-directory+json");
    const listed = ((await response.json()) as { keys: Record<string, unknown>[] }).keys;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: (await keys.signer("web_bot_auth"))!.kid });
    expect(listed[0]).not.toHaveProperty("d");
    expect((await keyDirectory(request, new SigningKeys({ DEPLOYMENT: "production" }, d1))).status).toBe(404);
  });
});
