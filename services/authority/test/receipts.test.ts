/** Signed, stored receipts: the D1 log, its keys and the read-only routes. Synthetic data only. */
import { verifyChain, parseChainExport } from "@spendwrit/receipts";
import type { ChainExport, PublicJwk, ReceiptId } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { atPreview, previewPr } from "../src/preview-origin.js";
import { ReceiptRoutes } from "../src/receipt-routes.js";
import { signedReceiptChains, VERIFY_WINDOW } from "../src/receipt-chains.js";
import { D1ReceiptLog, type ReceiptDraft } from "../src/receipts.js";
import { SigningKeys } from "../src/signing-keys.js";
import { CHAIRS, harness, REQUESTER, requestId, T0 } from "./harness.js";
import { expectSchema } from "./schemas.js";
import { migratedDb } from "./sqlite-d1.js";

const ISSUER = "https://spendwrit-buyer.pages.dev";
const RUN_A = { ...REQUESTER, demo_run: "run_visitor_a" };
const RUN_B = { ...REQUESTER, demo_run: "run_visitor_b" };
const SCOPE = { org_id: "org_juniper_bakery", demo_run: "run_visitor_a" };

function draft(n: number, request_id = "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d"): ReceiptDraft {
  return {
    receipt_id: `rcpt_test_${String(n).padStart(4, "0")}` as ReceiptId,
    request_id,
    event: "requisition_created",
    actor: { actor_id: "usr_requester_rowan", role: "requester" },
    subject: { requisition_id: "req_test0001" },
    checks: [],
    versions: { policy_version: "juniper-bakery-2026.12", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" },
    recorded_at: "2027-01-13T17:00:00Z",
    synthetic: true
  };
}

/** The harness app with the receipt routes added, as the Worker entry wires them. */
function rig() {
  const h = harness();
  const routes = (sessions: ConstructorParameters<typeof ReceiptRoutes>[0]["sessions"]) => new ReceiptRoutes({ log: h.receipts, keys: h.receipts.signingKeys, sessions, issuer: ISSUER, now: () => T0 });
  // The harness app resolves sessions itself; the routes get the same answer through its cookie.
  const get = async (path: string, persona: typeof RUN_A | null = null) => {
    const app = createApp(h.service, { resolve: async () => persona }, null, null, null, routes({ resolve: async () => persona }));
    const response = await app.fetch(new Request(`${ISSUER}${path}`), () => undefined);
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const purchase = async (persona: typeof RUN_A) => {
    const created = requestId();
    const a = await h.call("POST", "/api/requisitions", { persona, key: created, body: CHAIRS });
    const quotes = requestId();
    await h.call("POST", `/api/requisitions/${a.json!.requisition_id as string}/quote-requests`, { persona, key: quotes, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    return { created, quotes, receipt_id: a.json!.receipt_id as string };
  };
  const verify = async (chain: ChainExport) => {
    const jwks = { keys: await h.receipts.signingKeys.publicEs256() };
    const receiptKids = jwks.keys.filter((k) => k.kid!.includes("-receipt-")).map((k) => k.kid!);
    return verifyChain(chain, { jwks, receiptKids, approverKids: ["none"], expectedIssuer: ISSUER });
  };
  return { h, get, purchase, verify };
}

describe("signed receipts from a real quote round", () => {
  it("seals every step, matches the contract schema and verifies from the published keys alone", async () => {
    const { h, get, purchase } = rig();
    const { created } = await purchase(RUN_A);
    const records = h.receipts.records;
    expect(records.map((r) => r.event)).toEqual(["requisition_created", "precheck_decided", "quotes_requested", "quote_received", "quote_received", "quote_received", "award_made", "approval_requested"]);
    for (const r of records) expectSchema("receipt", r);

    const exported = await get(`/api/receipts/chain?request_id=${created}`);
    expect(exported.status).toBe(200);
    const chain = parseChainExport(exported.text) as ChainExport;
    expectSchema("chain-export", chain);
    const jwks = JSON.parse((await get("/.well-known/jwks.json")).text) as { keys: PublicJwk[] };
    const report = await verifyChain(chain, { jwks, receiptKids: [records[0]!.signature.kid], approverKids: ["none"], expectedIssuer: ISSUER });
    expect(report.breaks).toEqual([]);
    expect(report.valid).toBe(true);
    expect(await h.count("receipt_outbox")).toBe(0);
  });

  it("feeds the MCP verify_receipt tool the caller's own run", async () => {
    const { h, purchase } = rig();
    const a = await purchase(RUN_A);
    const source = signedReceiptChains({ log: h.receipts, keys: h.receipts.signingKeys, issuer: ISSUER, now: () => T0 });
    const loaded = (await source.load(RUN_A, { request_id: a.quotes }))!;
    expect(loaded.chain.length).toBe(8);
    expect((await verifyChain(loaded.chain, { ...loaded, expectedIssuer: ISSUER })).valid).toBe(true);
    expect(await source.load(RUN_B, { request_id: a.quotes })).toBeNull();
    const keyless = signedReceiptChains({ log: h.receipts, keys: new SigningKeys({ DEPLOYMENT: "production" }, h.d1), issuer: ISSUER, now: () => T0 });
    expect(await keyless.load(RUN_A, { request_id: a.quotes })).toBeNull();
  });

  it("an edited receipt fails verification at the edited place", async () => {
    const { get, purchase, verify } = rig();
    const { created } = await purchase(RUN_A);
    const chain = JSON.parse((await get(`/api/receipts/chain?request_id=${created}`)).text) as ChainExport;
    chain.receipts[6]!.amount!.amount_minor -= 100;
    const report = await verify(chain);
    expect(report.valid).toBe(false);
    expect(report.first_break).toMatchObject({ seq: 6 });
  });

  it("keeps each demo run in its own chain", async () => {
    const { get, purchase, verify } = rig();
    const a = await purchase(RUN_A);
    const b = await purchase(RUN_B);
    const chainA = JSON.parse((await get("/api/receipts/chain", RUN_A)).text) as ChainExport;
    const chainB = JSON.parse((await get(`/api/receipts/chain?request_id=${b.created}`)).text) as ChainExport;
    expect(chainA.chain_id).not.toBe(chainB.chain_id);
    expect(chainA.receipts[0]!.seq).toBe(0);
    expect(chainB.receipts[0]!.seq).toBe(0);
    expect(chainB.receipts.some((r) => r.request_id === a.quotes || r.request_id === a.created)).toBe(false);
    expect((await verify(chainA)).valid && (await verify(chainB)).valid).toBe(true);
  });

  it("a request that fails to commit leaves no receipt, and a replay adds none", async () => {
    const { h } = rig();
    const key = requestId();
    await h.call("POST", "/api/requisitions", { persona: RUN_A, key, body: CHAIRS });
    const before = h.receipts.records.length;
    const replay = await h.call("POST", "/api/requisitions", { persona: RUN_A, key, body: CHAIRS });
    expect(replay.json!.replayed).toBe(true);
    const row = h.receipts.stage(SCOPE, draft(1));
    await expect(h.d1.batch([row, h.d1.prepare("INSERT INTO requests (request_id) VALUES (NULL)")])).rejects.toThrow();
    await h.receipts.flush(SCOPE);
    expect(h.receipts.records.length).toBe(before);
  });
});

describe("receipt routes", () => {
  it("shows one receipt to its own run only", async () => {
    const { get, purchase } = rig();
    const { receipt_id } = await purchase(RUN_A);
    expect((await get(`/api/receipts/${receipt_id}`, RUN_A)).status).toBe(200);
    expect((await get(`/api/receipts/${receipt_id}`, RUN_B)).status).toBe(404);
    expect((await get(`/api/receipts/${receipt_id}`)).status).toBe(401);
  });

  it("without a session the export needs a known request ID", async () => {
    const { get, purchase } = rig();
    await purchase(RUN_A);
    expect((await get("/api/receipts/chain")).status).toBe(404);
    expect((await get(`/api/receipts/chain?request_id=${requestId()}`)).status).toBe(404);
    expect((await get("/api/receipts/chain?request_id=nope")).status).toBe(400);
    expect((await get("/api/receipts/chain?from_seq=-1", RUN_A)).status).toBe(400);
  });

  it("the request ID a supplier receives opens nothing without the visitor's session", async () => {
    const { h, get, purchase } = rig();
    const { created, quotes } = await purchase(RUN_A);
    const signed = (await h.d1.prepare("SELECT jws FROM quotes LIMIT 1").first<{ jws: string }>())!.jws;
    const seen = JSON.parse(Buffer.from(signed.split(".")[1]!, "base64url").toString()) as { request_id: string };
    expect(seen.request_id).toBe(quotes);
    expect((await get(`/api/receipts/chain?request_id=${quotes}`)).status).toBe(404);
    expect((await get(`/api/receipts/chain?request_id=${quotes}`, RUN_B)).status).toBe(404);
    expect((await get(`/api/receipts/chain?request_id=${quotes}`, RUN_A)).status).toBe(200);
    expect((await get(`/api/receipts/chain?request_id=${created}`)).status).toBe(200);
  });

  it("exports a purchase from its start to its own last receipt, and honours from_seq", async () => {
    const { h, get, purchase } = rig();
    const { created } = await purchase(RUN_A);
    await h.call("POST", "/api/requisitions", { persona: RUN_A, key: requestId(), body: CHAIRS });
    const chain = JSON.parse((await get(`/api/receipts/chain?request_id=${created}`)).text) as ChainExport;
    expect(chain.receipts).toHaveLength(8);
    const later = JSON.parse((await get("/api/receipts/chain?from_seq=5", RUN_A)).text) as ChainExport;
    expect(later).toMatchObject({ from_seq: 5, length: 5 });
  });

  it("publishes public keys only, with the contract's headers", async () => {
    const { get } = rig();
    const r = await get("/.well-known/jwks.json");
    expect(r.headers.get("content-type")).toBe("application/jwk-set+json");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const { keys } = JSON.parse(r.text) as { keys: Record<string, unknown>[] };
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(Object.keys(key).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
  });
});

describe("the receipt log", () => {
  it("a receipt left queued by a crash is sealed by the next read", async () => {
    const { h, get, purchase } = rig();
    const { created } = await purchase(RUN_A);
    await h.receipts.stage(SCOPE, draft(1, created)).run();
    const chain = JSON.parse((await get(`/api/receipts/chain?request_id=${created}`)).text) as ChainExport;
    expect(chain.receipts.at(-1)!.receipt_id).toBe("rcpt_test_0001");
  });

  it("verify_receipt checks a bounded window that ends at the receipt asked for", async () => {
    const d1 = migratedDb();
    const keys = new SigningKeys({ DEPLOYMENT: "local" }, d1);
    const log = new D1ReceiptLog(d1, keys);
    for (let i = 0; i < 60; i++) await log.stage(SCOPE, draft(i)).run();
    const source = signedReceiptChains({ log, keys, issuer: ISSUER, now: () => T0 });
    const loaded = (await source.load(RUN_A, { receipt_id: "rcpt_test_0050" }))!;
    expect(loaded.chain).toMatchObject({ from_seq: 11, length: VERIFY_WINDOW });
    const options = { ...loaded, expectedIssuer: ISSUER, expectGenesis: false };
    expect((await verifyChain(loaded.chain, { ...options, trustedPoints: [loaded.anchor!] })).valid).toBe(true);
    expect((await verifyChain(loaded.chain, options)).valid).toBe(false);
  });

  it("stays gap-free when many writers append at once", async () => {
    const d1 = migratedDb();
    const keys = new SigningKeys({ DEPLOYMENT: "local" }, d1);
    await Promise.all(Array.from({ length: 25 }, (_, i) => new D1ReceiptLog(d1, keys).append(SCOPE, draft(i))));
    const log = new D1ReceiptLog(d1, keys);
    await log.flush(SCOPE);
    const chain = (await log.export(SCOPE, { issuer: ISSUER, exported_at: "2027-01-13T17:00:01Z" }))!;
    expect(chain.receipts.map((r) => r.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(new Set(chain.receipts.map((r) => r.receipt_id)).size).toBe(25);
    const kid = (await keys.signer("receipt"))!.kid;
    expect((await verifyChain(chain, { jwks: { keys: await keys.publicEs256() }, receiptKids: [kid], approverKids: ["none"], expectedIssuer: ISSUER })).valid).toBe(true);
  });

  it("the database refuses to change or delete a sealed receipt", async () => {
    const d1 = migratedDb();
    await new D1ReceiptLog(d1, new SigningKeys({ DEPLOYMENT: "local" }, d1)).append(SCOPE, draft(1));
    expect(() => d1.db.exec("UPDATE receipts SET event = 'award_made'")).toThrow(/append-only/);
    expect(() => d1.db.exec("DELETE FROM receipts")).toThrow(/append-only/);
    expect(() => d1.db.exec("INSERT OR REPLACE INTO receipts SELECT chain_id, seq, receipt_id, org_id, demo_run, request_id, event, 'x', receipt_json, recorded_at FROM receipts")).toThrow(/append-only/);
  });

  it("refuses a draft that could never be sealed before the step commits", () => {
    const d1 = migratedDb();
    const log = new D1ReceiptLog(d1, new SigningKeys({ DEPLOYMENT: "local" }, d1));
    expect(() => log.stage(SCOPE, { ...draft(1), event: "card_minted" })).toThrow(/approved_action_digest/);
    expect(() => log.stage(SCOPE, { ...draft(1), versions: { ...draft(1).versions, model_version: "bad \ud800" } })).toThrow();
  });

  it("production with no key keeps receipts queued, exports nothing, and seals them in order once it has one", async () => {
    const d1 = migratedDb();
    const without = new D1ReceiptLog(d1, new SigningKeys({ DEPLOYMENT: "production" }, d1));
    await without.append(SCOPE, draft(1));
    await without.append(SCOPE, draft(2));
    expect(await without.export(SCOPE, { issuer: ISSUER, exported_at: "2027-01-13T17:00:01Z" })).toBeNull();

    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid: "buyer-receipt-20261225-testtest" });
    const withKey = new D1ReceiptLog(d1, new SigningKeys({ DEPLOYMENT: "production", RECEIPT_SIGNING_JWK: jwk }, d1));
    await withKey.append(SCOPE, draft(3));
    const chain = (await withKey.export(SCOPE, { issuer: ISSUER, exported_at: "2027-01-13T17:00:01Z" }))!;
    expect(chain.receipts.map((r) => r.receipt_id)).toEqual(["rcpt_test_0001", "rcpt_test_0002", "rcpt_test_0003"]);
    expect(chain.receipts[0]!.signature.kid).toBe("buyer-receipt-20261225-testtest");
  });
});

describe("signing keys", () => {
  it("only preview and local make their own keys; production ignores that table", async () => {
    const d1 = migratedDb();
    const made = await new SigningKeys({ DEPLOYMENT: "preview" }, d1).signer("receipt");
    expect(made!.kid).toMatch(/^preview-buyer-receipt-/);
    for (const DEPLOYMENT of ["production", "", "Preview"]) {
      const keys = new SigningKeys({ DEPLOYMENT }, d1);
      expect(await keys.signer("receipt")).toBeNull();
      expect(await keys.signer("mandate")).toBeNull();
    }
    expect((d1.db.prepare("SELECT COUNT(*) AS n FROM preview_signing_keys").get() as { n: number }).n).toBe(1);
  });

  it("racing isolates settle on one key per purpose, and purposes never share one", async () => {
    const d1 = migratedDb();
    const kids = await Promise.all(Array.from({ length: 5 }, () => new SigningKeys({ DEPLOYMENT: "preview" }, d1).signer("approval").then((k) => k!.kid)));
    expect(new Set(kids).size).toBe(1);
    const keys = new SigningKeys({ DEPLOYMENT: "preview" }, d1);
    const all = await Promise.all((["receipt", "mandate", "approval", "web_bot_auth"] as const).map((p) => keys.signer(p)));
    expect(new Set(all.map((k) => k!.publicJwk.x)).size).toBe(4);
    expect(all.every((k) => !k!.privateKey.extractable)).toBe(true);
  });

  it("a broken secret means no signer, even on preview", async () => {
    const d1 = migratedDb();
    expect(await new SigningKeys({ DEPLOYMENT: "preview", RECEIPT_SIGNING_JWK: "{}" }, d1).signer("receipt")).toBeNull();
  });
});

describe("per-PR preview origins", () => {
  const buyer = "https://spendwrit-pv-buyer.pages.dev";
  it("reads the PR from the buyer's or a sibling site's alias, on preview only", () => {
    expect(previewPr("https://pr-16.spendwrit-pv-buyer.pages.dev/api/x", buyer, "preview")).toBe(16);
    expect(previewPr("https://pr-16.spendwrit-pv-verifier.pages.dev/api/x", buyer, "preview")).toBe(16);
    for (const [url, deployment] of [
      ["https://pr-16.spendwrit-pv-buyer.pages.dev/", "production"],
      ["https://pr-16.other-buyer.pages.dev/", "preview"],
      ["http://pr-16.spendwrit-pv-buyer.pages.dev/", "preview"],
      ["https://pr-0.spendwrit-pv-buyer.pages.dev/", "preview"],
      ["https://spendwrit-pv-buyer.pages.dev/", "preview"],
      ["https://pr-16.spendwrit-pv-buyer.pages.dev.evil.example/", "preview"]
    ] as const) expect(previewPr(url, buyer, deployment), url).toBeNull();
  });
  it("names the alias, and leaves the configured origin alone otherwise", () => {
    expect(atPreview(buyer, 16)).toBe("https://pr-16.spendwrit-pv-buyer.pages.dev");
    expect(atPreview(buyer, null)).toBe(buyer);
  });
});
