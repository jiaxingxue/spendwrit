/**
 * Test helpers (not shipped in the Worker's import graph). Every key is generated in memory at
 * test time and never written anywhere. All data is synthetic; golden values come from
 * packages/contracts/fixtures.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthorizeRequest, PublicJwk, UcpCheckout } from "@spendwrit/contracts";
import { exportPublicJwk, generateEs256KeyPair, InMemoryNonceStore, issueClosedMandate, presentClosedMandate, type Jwks } from "@spendwrit/mandates";
import type { AuthorizeResult, SimAcquirerPort } from "./acquirer.js";
import { admissionFor, MOCK_ALLOW_UNSIGNED } from "./admission.js";
import { directoryDocument, DIRECTORY_MEDIA_TYPE, KeyDirectoryCache, type FetchLike } from "./web-bot-auth/directory.js";
import { ed25519Thumbprint } from "./web-bot-auth/message.js";
import { signRequest, type SignOptions, type WebBotAuthKey } from "./web-bot-auth/signer.js";
import { BUYER, configFor, type ConfigLetter } from "./configs.js";
import type { KitDeps } from "./deps.js";
import type { SupplierSigner } from "./keys.js";
import type { MisbehaviourMode } from "./misbehaviour.js";
import { route } from "./router.js";
import { KvSessionStore, MemoryKv } from "./store.js";
// Ajv with every contract schema (strict mode), shared with the contracts tests.
import { sharedAjv } from "../../../packages/contracts/test/helpers.js";

/** Errors of `value` against contracts schema `name` (optionally one of its $defs); [] = valid. */
export function schemaErrors(name: string, value: unknown, def?: string): string[] {
  const id = `https://spendwrit.dev/contracts/v1/${name}.json${def ? `#/$defs/${def}` : ""}`;
  const validate = sharedAjv().getSchema(id);
  if (!validate) throw new Error(`no schema ${id}`);
  return validate(value) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.keyword} ${e.message ?? ""}`);
}

const FIXTURES = join(import.meta.dirname, "../../../packages/contracts/fixtures");

export function golden<T = Record<string, unknown>>(rel: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, "valid", rel), "utf8")) as T;
}

/** Golden clock points (contracts fixtures, 12 Jan 2027 UTC). */
export const T = {
  quoteIssued: 1799773500, // 17:05:00
  checkoutCreated: 1799775660, // 17:41:00 (expires 23:41:00)
  mandateIssued: 1799775720, // 17:42:00
  authorizeRequested: 1799775780 // 17:43:00
} as const;

export const GOLDEN_IDEMPOTENCY = { complete: "d1e2f3a4-b5c6-4d7e-8f90-a1b2c3d4e5f6" } as const;

export interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
}

export async function makeKey(kid: string): Promise<TestKey> {
  const pair = await generateEs256KeyPair();
  return { kid, privateKey: pair.privateKey, publicJwk: await exportPublicJwk(pair.publicKey, { kid }) };
}

export async function makeSigner(letter: ConfigLetter): Promise<SupplierSigner> {
  const key = await makeKey(`supplier-${letter}-2027-01`);
  return { kid: key.kid, privateKey: key.privateKey, publicJwk: key.publicJwk };
}

/** A synthetic buyer Web Bot Auth key (Ed25519), generated in memory. */
export interface TestWbaKey extends WebBotAuthKey {
  publicJwk: { kty: "OKP"; crv: "Ed25519"; x: string };
}

export async function makeWbaKey(): Promise<TestWbaKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string };
  const publicJwk = { kty: "OKP" as const, crv: "Ed25519" as const, x: jwk.x };
  return { keyid: await ed25519Thumbprint(publicJwk), privateKey: pair.privateKey, publicJwk };
}

/** A stand-in for the buyer origin serving its key directory; counts requests. */
export class MockDirectoryHost {
  requests: string[] = [];
  keys: TestWbaKey["publicJwk"][];
  status = 200;
  /** When set, a fetch never settles and ignores its abort signal (a stuck shared fetch). */
  stall = false;
  constructor(keys: TestWbaKey["publicJwk"][]) {
    this.keys = keys;
  }
  readonly fetch: FetchLike = async (input) => {
    this.requests.push(input);
    if (this.stall) return new Promise<Response>(() => undefined);
    if (input !== `${BUYER.origin}/.well-known/http-message-signatures-directory` || this.status !== 200) return new Response("no", { status: this.status === 200 ? 404 : this.status });
    return new Response(JSON.stringify(await directoryDocument(this.keys)), { headers: { "content-type": DIRECTORY_MEDIA_TYPE, "cache-control": "max-age=300" } });
  };
}

/** Records every authorize; answers from a script (default: approve). */
export class MockSimAcquirer implements SimAcquirerPort {
  readonly calls: AuthorizeRequest[] = [];
  constructor(private readonly answer: (req: AuthorizeRequest, n: number) => AuthorizeResult | Promise<AuthorizeResult> = (_r, n) => ({ status: "approved", authorization_ref: `iauth_SYNTHETIC_${String(n).padStart(4, "0")}` })) {}
  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    this.calls.push(structuredClone(request));
    return this.answer(request, this.calls.length);
  }
}

/** Deterministic IDs: per-prefix queues, then `<prefix>_test_<n>`. */
export function idQueue(fixed: Record<string, string[]> = {}): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix) => {
    const queue = fixed[prefix];
    if (queue && queue.length > 0) return queue.shift() as string;
    const n = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, n);
    return `${prefix}_test_${String(n).padStart(4, "0")}`;
  };
}

export interface Harness {
  deps: KitDeps;
  acquirer: MockSimAcquirer;
  ledger: InMemoryNonceStore;
  issuer: TestKey;
  holder: TestKey;
  clock: { now: number };
  sleeps: number[];
  /** The buyer's Web Bot Auth key, its directory host and the supplier's directory cache. */
  wba: { key: TestWbaKey; host: MockDirectoryHost; directory: KeyDirectoryCache };
  /** Sends a request; `sign` signs it with the buyer key (overrides change the signing options). */
  fetch: (path: string, init?: RequestInit & { idempotencyKey?: string | null; ucpAgent?: string | null; sign?: boolean | Partial<SignOptions> }) => Promise<Response>;
  /** Builds the request `fetch` would send (signed or not) without routing it. */
  build: (path: string, init?: RequestInit & { idempotencyKey?: string | null; ucpAgent?: string | null; sign?: boolean | Partial<SignOptions> }) => Promise<Request>;
}

export async function harness(letter: ConfigLetter, options: { misbehaviour?: MisbehaviourMode[]; acquirer?: MockSimAcquirer; ids?: Record<string, string[]>; now?: number; withLedger?: boolean; admission?: string } = {}): Promise<Harness> {
  const config = configFor(letter);
  const issuer = await makeKey("authority-mandates-2027-01");
  const holder = await makeKey("buyer-holder-2027-01");
  const acquirer = options.acquirer ?? new MockSimAcquirer();
  const clock = { now: options.now ?? T.checkoutCreated };
  const ledger = new InMemoryNonceStore(() => clock.now);
  const sleeps: number[] = [];
  const wbaKey = await makeWbaKey();
  const host = new MockDirectoryHost([wbaKey.publicJwk]);
  const directory = new KeyDirectoryCache(host.fetch, () => clock.now);
  const store = new KvSessionStore(new MemoryKv());
  const deps: KitDeps = {
    config,
    misbehaviour: new Set(options.misbehaviour ?? []),
    signer: await makeSigner(letter),
    store,
    acquirer,
    ...(options.withLedger === false ? {} : { nonceLedger: ledger }),
    issuerJwks: { keys: [issuer.publicJwk] },
    expectedIssuer: BUYER.origin,
    admission: admissionFor(options.admission ?? MOCK_ALLOW_UNSIGNED, { trustedAgents: [BUYER.origin], directory, nonces: store, now: () => clock.now }),
    now: () => clock.now,
    newId: idQueue(options.ids),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    timeoutMs: 30_000
  };
  const build: Harness["build"] = async (path, init = {}) => {
    const { idempotencyKey, ucpAgent, sign, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (ucpAgent !== null) headers.set("ucp-agent", ucpAgent ?? `profile="${BUYER.origin}/.well-known/ucp"`);
    if (!headers.has("request-id")) headers.set("request-id", crypto.randomUUID());
    if (idempotencyKey !== null && (rest.method ?? "GET") !== "GET") headers.set("idempotency-key", idempotencyKey ?? crypto.randomUUID());
    if (rest.body !== undefined) headers.set("content-type", "application/json");
    const request = new Request(`${config.supplier.origin}${path}`, { ...rest, headers });
    if (!sign) return request;
    const overrides = sign === true ? {} : sign;
    const signed = await signRequest(request, { key: wbaKey, signatureAgent: BUYER.origin, created: clock.now, ...(path.startsWith("/ucp/") ? { extraComponents: ["idempotency-key"] } : {}), ...overrides });
    for (const [name, value] of Object.entries(signed)) headers.set(name, value);
    return new Request(request.url, { ...rest, headers });
  };
  const fetch: Harness["fetch"] = async (path, init = {}) => route(deps, await build(path, init));
  return { deps, acquirer, ledger, issuer, holder, clock, sleeps, wba: { key: wbaKey, host, directory }, fetch, build };
}

export const CHAIRS_SKU: Record<ConfigLetter, string> = { a: "A-CHAIR-ERGO-220", b: "B-SEAT-PRO-9", c: "C-CHAIR-ERGO-STD" };

export async function createCheckout(h: Harness, lines: { sku: string; quantity: number }[]): Promise<UcpCheckout> {
  const response = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: lines.map((l) => ({ item: { id: l.sku }, quantity: l.quantity })) }) });
  if (response.status !== 201) throw new Error(`create answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as UcpCheckout;
}

/** Buyer side (WS4/WS2 stand-in): issue and present an ap2.checkout_mandate over a checkout. */
export async function mandateFor(h: Harness, checkout: UcpCheckout, options: { mandateId?: string; approvedAmount?: number; now?: number; supplierJwks?: Jwks } = {}) {
  const now = options.now ?? h.clock.now;
  const issued = await issueClosedMandate({
    issuer: { iss: BUYER.origin, kid: h.issuer.kid, privateKey: h.issuer.privateKey },
    holderJwk: h.holder.publicJwk,
    checkout,
    supplierJwks: options.supplierJwks ?? { keys: [h.deps.signer.publicJwk] },
    merchantId: h.deps.config.supplier.merchant_id,
    ...(options.approvedAmount === undefined ? {} : { approved: { amount: { amount_minor: options.approvedAmount, currency: "USD" } } }),
    claims: {
      mandate_id: (options.mandateId ?? "mdc_chairs_0001") as `mdc_${string}`,
      request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
      quote_hash: "4dk0kZYBH0Af3LQH2XoClK9j2pMXWq0XflDdyZgydKo",
      policy_decision_digest: "QhynjieWj98QBHvjTpM2J5CQ1bmLx2RbOjdSVkRCbj4",
      approver_signature_ref: { receipt_id: "rcpt_approval_0001", kid: "approver-mika-2027-01", method: "inbox" }
    },
    now
  });
  if (!issued.ok) return issued;
  const presentation = await presentClosedMandate({ sdJwt: issued.value.sdJwt, holderPrivateKey: h.holder.privateKey, aud: h.deps.config.supplier.origin, now: now + 5 });
  return { ok: true as const, value: { ...issued.value, presentation } };
}

/** A UCP complete body shaped like the golden fixture, carrying `presentation`. */
export function completeBody(h: Harness, presentation: string, overrides: { mandateId?: string; token?: string } = {}) {
  const fixture = golden<{ payment: { instruments: Record<string, unknown>[] } }>("ucp-complete-request/chairs-supplier-a.json");
  const instrument = structuredClone(fixture.payment.instruments[0]) as { handler_id: string; credential: Record<string, unknown> };
  instrument.handler_id = h.deps.config.handler_id;
  if (overrides.mandateId) instrument.credential.mandate_id = overrides.mandateId;
  if (overrides.token) instrument.credential.token = overrides.token;
  return { payment: { instruments: [instrument] }, ap2: { checkout_mandate: presentation } };
}

export async function complete(h: Harness, checkoutId: string, body: unknown, idempotencyKey?: string) {
  const response = await h.fetch(`/ucp/v1/checkout-sessions/${checkoutId}/complete`, { method: "POST", body: JSON.stringify(body), ...(idempotencyKey ? { idempotencyKey } : {}) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> & { status?: string; messages?: { type: string; code: string; reason_code?: string; severity?: string }[] } };
}
