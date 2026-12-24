/**
 * RFC 9421 admission with the Web Bot Auth profile (draft-ietf-webbotauth-httpsig-protocol-01).
 * Every key is an Ed25519 key generated in memory at test time; the only fixed key material is
 * the draft's published Appendix E.2.1 test vector (public key only). All data is synthetic.
 */
import type { QuoteRequest } from "@spendwrit/contracts";
import { canonicalize } from "@spendwrit/mandates";
import { describe, expect, it } from "vitest";
import { BUYER, CONFIGS } from "../configs.js";
import { KvSessionStore, MemoryKv } from "../store.js";
import { golden, makeWbaKey, MockDirectoryHost, schemaErrors, T, type TestWbaKey } from "../test-support.js";
import { DIRECTORY_PATH, directoryUrl, parseDirectory, KeyDirectoryCache, MAX_DIRECTORY_KEYS, NEGATIVE_TTL_S, REFETCH_GAP_S, type KeyDirectoryCacheOptions } from "./directory.js";
import { ed25519Thumbprint, signatureBase } from "./message.js";
import { parseDictionary, serializeDictionary, type InnerList } from "./sf.js";
import { signRequest, type SignOptions } from "./signer.js";
import { ADMISSION_CODES, MAX_SIGNED_BODY_BYTES, verifyRequest, type VerifyOptions } from "./verify.js";

const QUOTES_URL = `${CONFIGS.a.supplier.origin}/api/quotes`;
// The authority sends the body as its JCS (RFC 8785) bytes, as the golden content_digest assumes.
const BODY = canonicalize(golden<QuoteRequest>("quote-request/chairs-supplier-a.json").body);

interface Setup {
  key: TestWbaKey;
  host: MockDirectoryHost;
  clock: { now: number };
  options: VerifyOptions;
  /** A signed quote request; `mutate` may change the request before signing headers are added. */
  sign: (overrides?: Partial<SignOptions>, init?: { url?: string; body?: string; headers?: Record<string, string> }) => Promise<Request>;
}

async function setup(cacheOptions: KeyDirectoryCacheOptions = {}): Promise<Setup> {
  const key = await makeWbaKey();
  const host = new MockDirectoryHost([key.publicJwk]);
  const clock = { now: T.quoteIssued };
  const options: VerifyOptions = { trustedAgents: [BUYER.origin], directory: new KeyDirectoryCache(host.fetch, () => clock.now, cacheOptions), nonces: new KvSessionStore(new MemoryKv()), now: () => clock.now };
  const sign: Setup["sign"] = async (overrides = {}, init = {}) => {
    const request = new Request(init.url ?? QUOTES_URL, { method: "POST", body: init.body ?? BODY, headers: { "content-type": "application/json", ...init.headers } });
    const headers = await signRequest(request, { key, signatureAgent: BUYER.origin, created: clock.now, ...overrides });
    const all = new Headers(request.headers);
    for (const [name, value] of Object.entries(headers)) all.set(name, value);
    return new Request(request.url, { method: "POST", body: init.body ?? BODY, headers: all });
  };
  return { key, host, clock, options, sign };
}

/** Re-send `request` with some headers replaced (null deletes) and optionally another URL or body. */
function alter(request: Request, change: { headers?: Record<string, string | null>; url?: string; body?: string; method?: string }): Request {
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(change.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request(change.url ?? request.url, { method: change.method ?? request.method, headers, body: change.body ?? request.clone().body, duplex: "half" } as RequestInit);
}

async function code(request: Request, options: VerifyOptions): Promise<string> {
  const result = await verifyRequest(request, options);
  return result.ok ? "ok" : result.code;
}

describe("Web Bot Auth draft -01 interop", () => {
  it("verifies the draft's Appendix E.2.1 Ed25519 test vector with our signature base", async () => {
    // Public test key of RFC 9421 Appendix B.1.4, which the draft's vector uses.
    const x = "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs";
    expect(await ed25519Thumbprint({ kty: "OKP", crv: "Ed25519", x })).toBe("poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U");
    const input = `sig2=("@authority" "signature-agent";key="sig2");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=4889289600;nonce="n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==";tag="web-bot-auth"`;
    const request = new Request("https://example.com/", { headers: { "signature-agent": `sig2="https://signature-agent.test"`, "signature-input": input } });
    const base = signatureBase(request, parseDictionary(input).get("sig2") as InnerList);
    const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, { name: "Ed25519" }, false, ["verify"]);
    const sig = Uint8Array.from(atob("CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ=="), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("Ed25519", key, sig, new TextEncoder().encode(base))).toBe(true);
    expect(serializeDictionary(parseDictionary(input))).toBe(input);
  });

  it("maps Signature-Agent values to the well-known key directory URL and refuses others", () => {
    expect(directoryUrl(BUYER.origin)).toBe(`${BUYER.origin}${DIRECTORY_PATH}`);
    expect(directoryUrl(`${BUYER.origin}/`)).toBe(`${BUYER.origin}${DIRECTORY_PATH}`);
    expect(directoryUrl(`${BUYER.origin}${DIRECTORY_PATH}`)).toBe(`${BUYER.origin}${DIRECTORY_PATH}`);
    for (const bad of ["http://spendwrit-buyer.pages.dev", `${BUYER.origin}/keys.json`, `${BUYER.origin}/?x=1`, "https://user@spendwrit-buyer.pages.dev", "not a url"]) expect(directoryUrl(bad), bad).toBeUndefined();
  });
});

describe("buyer-side signer", () => {
  it("produces the frozen quote-request http_signature shape (contracts schema)", async () => {
    const s = await setup();
    const request = await s.sign({ nonce: "c3ludGhldGljLW5vbmNlLXF1b3RlLXJlcXVlc3QtYQ", expires: s.clock.now + 300 });
    const input = parseDictionary(request.headers.get("signature-input")!).get("sig1") as InnerList;
    const p = Object.fromEntries(input.params);
    const fixture = golden<QuoteRequest>("quote-request/chairs-supplier-a.json");
    const quoteRequest: QuoteRequest = {
      body: fixture.body,
      http_signature: {
        method: "POST",
        target_uri: QUOTES_URL,
        content_digest: request.headers.get("content-digest")!,
        label: "sig1",
        covered_components: input.items.map((i) => i.value) as QuoteRequest["http_signature"]["covered_components"],
        created: p.created as number,
        expires: p.expires as number,
        keyid: p.keyid as string,
        alg: p.alg as "ed25519",
        nonce: p.nonce as string,
        tag: p.tag as "web-bot-auth",
        signature_agent: BUYER.origin,
        signature: request.headers.get("signature")!
      },
      synthetic: true
    };
    expect(schemaErrors("quote-request", quoteRequest)).toEqual([]);
    expect(quoteRequest.http_signature.content_digest).toBe(fixture.http_signature.content_digest);
    expect(request.headers.get("signature-agent")).toBe(`sig1="${BUYER.origin}"`);
    expect(request.headers.get("signature-input")).toContain(`"signature-agent";key="sig1"`);
  });
});

describe("RFC 9421 admission (supplier side)", () => {
  it("lists every refusal code once", () => {
    expect(new Set(ADMISSION_CODES).size).toBe(ADMISSION_CODES.length);
  });

  it("admits a correctly signed request (happy path) and fetches the directory once", async () => {
    const s = await setup();
    const result = await verifyRequest(await s.sign(), s.options);
    expect(result).toMatchObject({ ok: true, keyid: s.key.keyid, agent: BUYER.origin, label: "sig1" });
    expect((await verifyRequest(await s.sign(), s.options)).ok).toBe(true);
    expect(s.host.requests).toEqual([`${BUYER.origin}${DIRECTORY_PATH}`]);
  });

  it("refuses a tampered component: path, method, authority, body or Signature-Agent", async () => {
    const s = await setup();
    const signed = await s.sign();
    expect(await code(alter(signed, { url: `${CONFIGS.a.supplier.origin}/api/quotes2` }), s.options)).toBe("signature_invalid");
    expect(await code(alter(signed, { method: "PUT" }), s.options)).toBe("signature_invalid");
    expect(await code(alter(signed, { url: `${CONFIGS.b.supplier.origin}/api/quotes` }), s.options)).toBe("signature_invalid");
    const tampered = BODY.replace('"quantity":20', '"quantity":200');
    expect(tampered).not.toBe(BODY);
    expect(await code(alter(signed, { body: tampered }), s.options)).toBe("content_digest_mismatch");
    // A recomputed digest still fails: content-digest is a covered component.
    const recomputed = (await s.sign({}, { body: tampered })).headers.get("content-digest")!;
    expect(await code(alter(signed, { body: tampered, headers: { "content-digest": recomputed } }), s.options)).toBe("signature_invalid");
    expect(await code(alter(signed, { headers: { "signature-agent": `sig1="${BUYER.origin}/"` } }), s.options)).toBe("signature_invalid");
    // Nothing above burnt the nonce: the untouched request is still admitted once.
    expect(await code(signed, s.options)).toBe("ok");
  });

  it("refuses an expired signature, one from the future, and a window over 300 s", async () => {
    const s = await setup();
    const signed = await s.sign({ expires: s.clock.now + 60 });
    s.clock.now += 61;
    expect(await code(signed, s.options)).toBe("signature_expired");
    expect(await code(await s.sign({ created: s.clock.now + 120, expires: s.clock.now + 180 }), s.options)).toBe("signature_not_yet_valid");
    expect(await code(await s.sign({ expires: s.clock.now + 301 }), s.options)).toBe("validity_too_long");
    expect(await code(await s.sign({ expires: s.clock.now }), s.options)).toBe("signature_params_invalid");
  });

  it("refuses a replayed nonce", async () => {
    const s = await setup();
    const signed = await s.sign();
    expect(await code(signed.clone(), s.options)).toBe("ok");
    expect(await code(signed, s.options)).toBe("nonce_replayed");
    // The same nonce under a fresh signature is still a replay.
    const nonce = Object.fromEntries((parseDictionary(signed.headers.get("signature-input")!).get("sig1") as InnerList).params).nonce as string;
    s.clock.now += 5;
    expect(await code(await s.sign({ nonce }), s.options)).toBe("nonce_replayed");
  });

  it("refuses an unknown key, and a known keyid signed by another key", async () => {
    const s = await setup();
    const stranger = await makeWbaKey();
    expect(await code(await s.sign({ key: stranger }), s.options)).toBe("key_unknown");
    expect(await code(await s.sign({ key: { keyid: s.key.keyid, privateKey: stranger.privateKey } }), s.options)).toBe("signature_invalid");
  });

  it("refuses a missing, legacy-form or untrusted Signature-Agent", async () => {
    const s = await setup();
    const signed = await s.sign();
    expect(await code(alter(signed, { headers: { "signature-agent": null } }), s.options)).toBe("signature_agent_missing");
    expect(await code(alter(signed, { headers: { "signature-agent": `"${BUYER.origin}"` } }), s.options)).toBe("signature_agent_malformed");
    expect(await code(alter(signed, { headers: { "signature-agent": `sig2="${BUYER.origin}"` } }), s.options)).toBe("signature_agent_malformed");
    // A member with parameters must be ignored (draft -01), so it counts as missing.
    expect(await code(alter(signed, { headers: { "signature-agent": `sig1="${BUYER.origin}";x=1` } }), s.options)).toBe("signature_agent_malformed");
    expect(await code(await s.sign({ signatureAgent: "https://spendwrit-buyer-evil.pages.dev" }), s.options)).toBe("signature_agent_untrusted");
    expect(s.host.requests).toEqual([]);
  });

  it("refuses unsigned, malformed or wrongly parameterised requests with specific codes", async () => {
    const s = await setup();
    const signed = await s.sign();
    const input = signed.headers.get("signature-input")!;
    expect(await code(alter(signed, { headers: { signature: null, "signature-input": null } }), s.options)).toBe("signature_missing");
    expect(await code(alter(signed, { headers: { signature: null } }), s.options)).toBe("signature_missing");
    expect(await code(alter(signed, { headers: { "signature-input": "sig1=(" } }), s.options)).toBe("signature_malformed");
    expect(await code(alter(signed, { headers: { signature: "sig1=:AAAA:" } }), s.options)).toBe("signature_malformed");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(`;tag="web-bot-auth"`, "") } }), s.options)).toBe("signature_params_invalid");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(`alg="ed25519"`, `alg="rsa-pss-sha512"`) } }), s.options)).toBe("alg_not_allowed");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(/;nonce="[^"]+"/, "") } }), s.options)).toBe("nonce_missing");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(/;keyid="[^"]+"/, "") } }), s.options)).toBe("signature_params_invalid");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(` "content-digest"`, "") } }), s.options)).toBe("components_missing");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(` "signature-agent";key="sig1"`, "") } }), s.options)).toBe("components_missing");
    expect(await code(alter(signed, { headers: { "content-digest": null } }), s.options)).toBe("content_digest_mismatch");
    expect(await code(alter(signed, { headers: { "signature-input": input.replace(`"@path"`, `"@path" "x-not-sent"`) } }), s.options)).toBe("components_missing");
    expect(await code(signed, s.options)).toBe("ok");
  });

  it("caches the key directory, refetches for an unknown keyid (rotation) and keeps failures briefly", async () => {
    const s = await setup();
    expect(await code(await s.sign(), s.options)).toBe("ok");
    const rotated = await makeWbaKey();
    s.host.keys = [rotated.publicJwk];
    // Within the refetch gap, the cached copy answers: the new key is not known yet.
    expect(await code(await s.sign({ key: rotated }), s.options)).toBe("key_unknown");
    expect(s.host.requests.length).toBe(1);
    s.clock.now += REFETCH_GAP_S;
    expect(await code(await s.sign({ key: rotated }), s.options)).toBe("ok");
    expect(s.host.requests.length).toBe(2);
    // The old key left the directory, so it is refused from the refreshed copy without a fetch.
    expect(await code(await s.sign(), s.options)).toBe("key_unknown");
    expect(s.host.requests.length).toBe(2);

    const down = await setup();
    down.host.status = 500;
    expect(await code(await down.sign(), down.options)).toBe("directory_unavailable");
    down.host.status = 200;
    expect(await code(await down.sign(), down.options)).toBe("directory_unavailable");
    expect(down.host.requests.length).toBe(1);
    down.clock.now += NEGATIVE_TTL_S;
    expect(await code(await down.sign(), down.options)).toBe("ok");
  });

  it("keeps serving good cached keys when a refetch forced by an unknown keyid fails (§6.10)", async () => {
    // The attack: anyone can copy the public Signature-Agent value and send an unknown keyid
    // while the buyer's directory is briefly down. That must not evict the good key.
    const s = await setup();
    expect(await code(await s.sign(), s.options)).toBe("ok");
    s.clock.now += REFETCH_GAP_S;
    s.host.status = 500;
    const stranger = await makeWbaKey();
    expect(await code(await s.sign({ key: stranger }), s.options)).toBe("key_unknown");
    expect(s.host.requests.length).toBe(2);
    expect(await code(await s.sign(), s.options)).toBe("ok");
    // The failure backs off: another unknown keyid right away makes no new fetch.
    expect(await code(await s.sign({ key: stranger }), s.options)).toBe("key_unknown");
    expect(s.host.requests.length).toBe(2);
    // Once the good copy's own validity (max-age=300) has passed, a failing directory fails closed.
    s.clock.now += 300;
    expect(await code(await s.sign(), s.options)).toBe("directory_unavailable");
  });

  it("times out a stalled directory fetch, failing closed for unknown keys only", async () => {
    const cold = await setup({ fetchTimeoutMs: 20 });
    cold.host.stall = true;
    expect(await code(await cold.sign(), cold.options)).toBe("directory_unavailable");

    const s = await setup({ fetchTimeoutMs: 20 });
    expect(await code(await s.sign(), s.options)).toBe("ok");
    s.clock.now += REFETCH_GAP_S;
    s.host.stall = true;
    const rotated = await makeWbaKey();
    s.host.keys = [s.key.publicJwk, rotated.publicJwk];
    // An unknown keyid starts a fetch that never settles; it and the known key, which shares
    // that in-flight fetch's wait, both answer within the timeout.
    const [unknown, known] = await Promise.all([code(await s.sign({ key: rotated }), s.options), code(await s.sign(), s.options)]);
    expect(unknown).toBe("directory_unavailable");
    expect(known).toBe("ok");
    expect(s.host.requests.length).toBe(2);
    // The stuck promise is not reused forever: a later request starts a fresh fetch.
    s.clock.now += 1;
    s.host.stall = false;
    expect(await code(await s.sign({ key: rotated }), s.options)).toBe("ok");
    expect(s.host.requests.length).toBe(3);
  });

  it("refuses an oversized body after the signature check, and a directory with too many keys", async () => {
    const s = await setup();
    const big = JSON.stringify({ synthetic: true, pad: "x".repeat(MAX_SIGNED_BODY_BYTES) });
    expect(await code(await s.sign({}, { body: big }), s.options)).toBe("body_too_large");
    const many = await Promise.all(Array.from({ length: MAX_DIRECTORY_KEYS + 1 }, () => makeWbaKey()));
    await expect(parseDirectory(JSON.stringify({ keys: many.map((k) => k.publicJwk) }))).rejects.toThrow(/more than/);
  });

  it("ignores private, non-Ed25519 and expired keys in the directory", async () => {
    const s = await setup();
    const expired = await makeWbaKey();
    s.host.keys = [{ ...expired.publicJwk, exp: s.clock.now - 1 } as TestWbaKey["publicJwk"]];
    expect(await code(await s.sign({ key: expired }), s.options)).toBe("key_unknown");
    const keys = await parseDirectory(JSON.stringify({ keys: [{ ...s.key.publicJwk, d: syntheticPrivateD() }, { kty: "EC", crv: "P-256", x: "AA", y: "AA" }, { ...s.key.publicJwk, use: "enc" }, s.key.publicJwk] }));
    expect([...keys.keys()]).toEqual([s.key.keyid]);
  });
});

/** A random, synthetic private-key member, made at run time so no key-shaped literal sits in the repo. */
function syntheticPrivateD(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
