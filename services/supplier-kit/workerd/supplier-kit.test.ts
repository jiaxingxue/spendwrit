/**
 * The Supplier Kit Worker bundled with esbuild and run inside workerd (Miniflare), as deployed:
 * one bundle, configs a, b and c (plus C in overcharge mode), its SupplierState Durable Object
 * (SQLite), a stand-in authority Worker hosting the real NonceLedger Durable Object (bound by
 * script name, as wrangler.*.toml will once spendwrit-authority exists) and a mock sim-acquirer
 * behind a service binding. Keys are generated per run, in memory. All data is synthetic.
 */
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthorizeRequest, SignedQuote, UcpCheckout } from "@spendwrit/contracts";
import { issueClosedMandate, presentClosedMandate } from "@spendwrit/mandates";
import { canonicalize } from "@spendwrit/mandates";
import { CHAIRS_SKU, golden, makeKey, makeWbaKey, schemaErrors, type TestKey, type TestWbaKey } from "../src/test-support.js";
import { directoryDocument } from "../src/web-bot-auth/directory.js";
import { signRequest } from "../src/web-bot-auth/signer.js";
import { CONFIGS, type ConfigLetter } from "../src/configs.js";

const ROOT = `${import.meta.dirname}/..`;
const BUYER = "https://spendwrit-buyer.pages.dev";

const AUTHORITY_ENTRY = `
import { NonceLedger } from "@spendwrit/mandates";
export { NonceLedger };
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const stub = env.NONCE_LEDGER.get(env.NONCE_LEDGER.idFromName("closed-mandate-nonces-v1"));
    return stub.fetch(new Request("https://nonce-ledger" + url.pathname + url.search, request));
  }
};`;

const ACQUIRER_ENTRY = `
const calls = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/calls") return Response.json(calls);
    if (url.pathname === "/authorize" && request.method === "POST") {
      calls.push(await request.json());
      return Response.json({ status: "approved", authorization_ref: "iauth_SYNTHETIC_" + String(calls.length).padStart(4, "0") });
    }
    return new Response("not found", { status: 404 });
  }
};`;

async function bundle(contents: string): Promise<string> {
  const out = await build({ stdin: { contents, resolveDir: ROOT, loader: "ts" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false, conditions: ["workerd", "worker"] });
  return out.outputFiles[0]!.text;
}

function workerOf(name: string, code: string, env: Record<string, unknown>, exportsMap: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    ...extra,
    config: {
      name,
      compatibilityDate: "2026-12-01",
      manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: code } } },
      env,
      exports: exportsMap
    }
  };
}

let mf: Miniflare;
let issuer: TestKey;
let holder: TestKey;
const supplierKeys = {} as Record<ConfigLetter, TestKey>;
let wbaKey: TestWbaKey;
const directoryFetches: string[] = [];

beforeAll(async () => {
  issuer = await makeKey("authority-mandates-2027-01");
  holder = await makeKey("buyer-holder-2027-01");
  for (const letter of ["a", "b", "c"] as const) supplierKeys[letter] = await makeKey(`supplier-${letter}-2027-01`);
  wbaKey = await makeWbaKey();
  const directoryBody = JSON.stringify(await directoryDocument([wbaKey.publicJwk]));
  const supplierCode = await bundle(`export { default, SupplierState } from "./src/index.ts";`);
  const supplier = async (name: string, letter: ConfigLetter, misbehaviour = "", admission = "mock-allow-unsigned") =>
    workerOf(
      name,
      supplierCode,
      {
        SUPPLIER_CONFIG: { type: "text", value: letter },
        AUTHORITY_ISSUER: { type: "text", value: BUYER },
        AUTHORITY_MANDATE_JWKS: { type: "text", value: JSON.stringify({ keys: [issuer.publicJwk] }) },
        QUOTE_SIGNING_JWK: { type: "text", value: JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", supplierKeys[letter].privateKey)), kid: supplierKeys[letter].kid, alg: "ES256", use: "sig" }) },
        ...(admission ? { ADMISSION: { type: "text", value: admission } } : {}),
        MISBEHAVIOUR: { type: "text", value: misbehaviour },
        SUPPLIER_STATE: { type: "durable-object", worker: name, exportName: "SupplierState" },
        NONCE_LEDGER: { type: "durable-object", worker: "authority", exportName: "NonceLedger" },
        SIM_ACQUIRER: { type: "worker", worker: "sim-acquirer" }
      },
      { SupplierState: { type: "durable-object", storage: "sqlite" } },
      // Outbound fetches (the buyer's key directory) go to this stand-in buyer origin.
      {
        dev: {
          outboundService: {
            type: "fetcher",
            handler: (request: Request) => {
              directoryFetches.push(request.url);
              return request.url === `${BUYER}/.well-known/http-message-signatures-directory` ? new Response(directoryBody, { headers: { "content-type": "application/http-message-signatures-directory+json", "cache-control": "max-age=300" } }) : new Response("not found", { status: 404 });
            }
          }
        }
      }
    );
  mf = new Miniflare({
    workers: [
      await supplier("supplier-a", "a"),
      await supplier("supplier-b", "b"),
      await supplier("supplier-c", "c"),
      await supplier("supplier-c-overcharge", "c", "overcharge"),
      await supplier("supplier-a-signed", "a", "", ""),
      workerOf("authority", await bundle(AUTHORITY_ENTRY), { NONCE_LEDGER: { type: "durable-object", worker: "authority", exportName: "NonceLedger" } }, { NonceLedger: { type: "durable-object", storage: "sqlite" } }),
      workerOf("sim-acquirer", await bundle(ACQUIRER_ENTRY), {})
    ]
  } as never);
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
});

async function call(worker: string, path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const fetcher = await mf.getWorker(worker);
  const origin = CONFIGS[(worker.split("-")[1] ?? "a") as ConfigLetter].supplier.origin;
  const headers: Record<string, string> = { "ucp-agent": `profile="${BUYER}/.well-known/ucp"`, "request-id": crypto.randomUUID() };
  if (init.method && init.method !== "GET") headers["idempotency-key"] = init.idempotencyKey ?? crypto.randomUUID();
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetcher.fetch(`${origin}${path}`, { method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function calls(): Promise<AuthorizeRequest[]> {
  const fetcher = await mf.getWorker("sim-acquirer");
  return (await (await fetcher.fetch("https://sim-acquirer/calls")).json()) as AuthorizeRequest[];
}

async function presentMandate(letter: ConfigLetter, checkout: UcpCheckout, mandateId: string) {
  const now = Math.floor(Date.now() / 1000);
  const issued = await issueClosedMandate({
    issuer: { iss: BUYER, kid: issuer.kid, privateKey: issuer.privateKey },
    holderJwk: holder.publicJwk,
    checkout,
    supplierJwks: { keys: [supplierKeys[letter].publicJwk] },
    merchantId: CONFIGS[letter].supplier.merchant_id,
    claims: { mandate_id: mandateId as `mdc_${string}`, request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", quote_hash: "4dk0kZYBH0Af3LQH2XoClK9j2pMXWq0XflDdyZgydKo", policy_decision_digest: "QhynjieWj98QBHvjTpM2J5CQ1bmLx2RbOjdSVkRCbj4", approver_signature_ref: { receipt_id: "rcpt_approval_0001", kid: "approver-mika-2027-01", method: "inbox" } },
    now
  });
  if (!issued.ok) throw new Error(issued.reason_code);
  return { ...issued.value, presentation: await presentClosedMandate({ sdJwt: issued.value.sdJwt, holderPrivateKey: holder.privateKey, aud: CONFIGS[letter].supplier.origin, now }) };
}

function completeBody(letter: ConfigLetter, presentation: string, mandateId: string) {
  return {
    payment: { instruments: [{ id: "instr_chairs_0001", handler_id: CONFIGS[letter].handler_id, type: "card", selected: true, credential: { type: "spendwrit_issuing_card_ref", token: "ic_SYNTHETIC_single_use_0001", expiry: "2027-01-12T18:12:00Z", mandate_id: mandateId } }] },
    ap2: { checkout_mandate: presentation }
  };
}

describe("Supplier Kit on workerd", () => {
  for (const letter of ["a", "b", "c"] as const) {
    it(`Supplier ${letter.toUpperCase()}: profile, signed quote, UCP create → complete → authorize`, async () => {
      const worker = `supplier-${letter}`;
      const profile = await call(worker, "/.well-known/ucp");
      expect(profile.status).toBe(200);
      expect((profile.json.keys as { kid: string }[])[0]!.kid).toBe(supplierKeys[letter].kid);

      const request = structuredClone(golden<{ body: Record<string, unknown> }>("quote-request/chairs-supplier-a.json").body);
      request.supplier = { merchant_id: CONFIGS[letter].supplier.merchant_id, origin: CONFIGS[letter].supplier.origin };
      const quote = await call(worker, "/api/quotes", { method: "POST", body: request });
      expect(quote.status).toBe(200);
      expect(schemaErrors("signed-quote", quote.json)).toEqual([]);
      expect((quote.json as unknown as SignedQuote).payload.lines[0]!.sku).toBe(CHAIRS_SKU[letter]);

      const created = await call(worker, "/ucp/v1/checkout-sessions", { method: "POST", body: { line_items: [{ item: { id: CHAIRS_SKU[letter] }, quantity: 20 }] } });
      expect(created.status).toBe(201);
      const checkout = created.json as unknown as UcpCheckout;
      expect(schemaErrors("ucp-checkout", checkout)).toEqual([]);
      expect((await call(worker, `/ucp/v1/checkout-sessions/${checkout.id}`)).json).toEqual(checkout);

      const mandateId = `mdc_workerd_${letter}_0001`;
      const mandate = await presentMandate(letter, checkout, mandateId);
      const done = await call(worker, `/ucp/v1/checkout-sessions/${checkout.id}/complete`, { method: "POST", body: completeBody(letter, mandate.presentation, mandateId) });
      expect(done.status).toBe(200);
      expect(done.json.status).toBe("completed");
      const sent = (await calls()).filter((c) => c.mandate_id === mandateId);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.amount.amount_minor).toBe(checkout.totals.find((t) => t.type === "total")!.amount);
      expect(schemaErrors("authorize-request", sent[0])).toEqual([]);
    });
  }

  it("rejects a complete whose nonce the authority's ledger already consumed (cross-Worker DO binding)", async () => {
    const created = await call("supplier-a", "/ucp/v1/checkout-sessions", { method: "POST", body: { line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 2 }] } });
    const checkout = created.json as unknown as UcpCheckout;
    const mandateId = "mdc_workerd_replay_0001";
    const mandate = await presentMandate("a", checkout, mandateId);
    const authority = await mf.getWorker("authority");
    const consumed = await authority.fetch("https://authority/consume", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: mandate.nonce, mandate_id: mandateId, expires_at: mandate.expires_at }) });
    expect(consumed.status).toBe(200);
    const result = await call("supplier-a", `/ucp/v1/checkout-sessions/${checkout.id}/complete`, { method: "POST", body: completeBody("a", mandate.presentation, mandateId) });
    expect(result.json.status).toBe("ready_for_complete");
    expect(result.json.messages).toMatchObject([{ code: "mandate_scope_mismatch", reason_code: "MANDATE_NONCE_REPLAYED" }]);
    expect((await calls()).filter((c) => c.mandate_id === mandateId)).toHaveLength(0);
  });

  it("idempotent replay survives in the SupplierState Durable Object", async () => {
    const key = crypto.randomUUID();
    const body = { line_items: [{ item: { id: "B-MON-27" }, quantity: 3 }] };
    const first = await call("supplier-b", "/ucp/v1/checkout-sessions", { method: "POST", body, idempotencyKey: key });
    const second = await call("supplier-b", "/ucp/v1/checkout-sessions", { method: "POST", body, idempotencyKey: key });
    expect(second).toEqual(first);
    const conflict = await call("supplier-b", "/ucp/v1/checkout-sessions", { method: "POST", body: { line_items: [{ item: { id: "B-MON-27" }, quantity: 4 }] }, idempotencyKey: key });
    expect(conflict.status).toBe(409);
  });

  it("the MISBEHAVIOUR config switch reaches the deployed bundle (Supplier C overcharge)", async () => {
    const created = await call("supplier-c-overcharge", "/ucp/v1/checkout-sessions", { method: "POST", body: { line_items: [{ item: { id: "C-FLOUR-BREAD-25KG" }, quantity: 4 }] } });
    const checkout = created.json as unknown as UcpCheckout;
    expect(checkout.totals.find((t) => t.type === "total")!.amount).toBe(18000);
    const mandateId = "mdc_workerd_overcharge_0001";
    const mandate = await presentMandate("c", checkout, mandateId);
    await call("supplier-c-overcharge", `/ucp/v1/checkout-sessions/${checkout.id}/complete`, { method: "POST", body: completeBody("c", mandate.presentation, mandateId) });
    const sent = (await calls()).filter((c) => c.mandate_id === mandateId);
    expect(sent.map((c) => c.amount.amount_minor)).toEqual([18100]);
  });
  it("RFC 9421 admission on, as deployed: unsigned denied, signed admitted once, replay denied", async () => {
    const worker = await mf.getWorker("supplier-a-signed");
    const origin = CONFIGS.a.supplier.origin;
    const body = canonicalize(golden<{ body: Record<string, unknown> }>("quote-request/chairs-supplier-a.json").body);
    const unsigned = await worker.fetch(`${origin}/api/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(unsigned.status).toBe(401);
    expect(((await unsigned.json()) as { type: string }).type).toBe("https://spendwrit.dev/problems/admission-signature-missing");

    const request = new Request(`${origin}/api/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body });
    const headers = { "content-type": "application/json", ...(await signRequest(request, { key: wbaKey, signatureAgent: BUYER, created: Math.floor(Date.now() / 1000) })) };
    const signed = await worker.fetch(`${origin}/api/quotes`, { method: "POST", headers, body });
    expect(signed.status).toBe(200);
    expect(schemaErrors("signed-quote", await signed.json())).toEqual([]);
    expect(directoryFetches).toEqual([`${BUYER}/.well-known/http-message-signatures-directory`]);

    const replay = await worker.fetch(`${origin}/api/quotes`, { method: "POST", headers, body });
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { type: string }).type).toBe("https://spendwrit.dev/problems/admission-nonce-replayed");
  });
});
