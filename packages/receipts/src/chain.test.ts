import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ChainExport, PublicJwk, Receipt } from "@spendwrit/contracts";
import { b64uEncode, exportPublicJwk, generateEs256KeyPair, sha256B64u } from "@spendwrit/mandates";
import { exportChain, parseChainExport, receiptsForRequest } from "./export.js";
import { JWKS_CONTENT_TYPE, buildJwks, jwksResponse, jwksUriFor } from "./jwks.js";
import { importEs256PrivateJwk, jwkThumbprint, signDetached, verifyDetached } from "./jws.js";
import { APPROVER_SIGNATURE_DOMAIN, GENESIS_PREV_HASH, ReceiptChainWriter, ReceiptError, approverSigningPayload, genesisHead, receiptSigningPayload, sealReceipt, signApproval } from "./record.js";
import { APPROVER_KID, ISSUER, RECEIPT_KID, assertSchema, draftFor, honestChain, makeKeys, pins } from "./test-support.js";
import { verifyChain } from "./verify.js";

const text = (value: unknown): string => b64uEncode(new TextEncoder().encode(JSON.stringify(value)));

describe("sealing receipts", () => {
  it("fills chain fields, links to the genesis, and every sealed receipt matches the contract schema", async () => {
    const keys = await makeKeys();
    const { writer } = await honestChain(14, keys);
    expect(writer.receipts[0]?.prev_hash).toBe(GENESIS_PREV_HASH);
    writer.receipts.forEach((receipt, seq) => {
      expect(receipt.seq).toBe(seq);
      if (seq > 0) expect(receipt.prev_hash).toBe(writer.receipts[seq - 1]?.hash);
      assertSchema("receipt", receipt);
    });
    expect(writer.head).toEqual({ chain_id: "chn_synthetic_test", next_seq: 14, prev_hash: writer.receipts[13]?.hash });
  });

  it("refuses drafts that break the contract's conditional rules or set chain fields", async () => {
    const keys = await makeKeys();
    const head = genesisHead("chn_synthetic_test");
    const approval = await draftFor(0, "approval_decided", keys);
    const { approved_action_digest: _d, ...noDigest } = approval;
    void _d;
    await expect(sealReceipt(head, noDigest, keys.authority)).rejects.toThrow(ReceiptError);
    const { approver_signature: _a, ...noApprover } = approval;
    void _a;
    await expect(sealReceipt(head, noApprover, keys.authority)).rejects.toThrow(/approver_signature/);
    for (const event of ["mandate_issued", "card_minted", "authorization_decided"] as const) {
      const { approved_action_digest: _x, ...draft } = await draftFor(0, event, keys);
      void _x;
      await expect(sealReceipt(head, draft, keys.authority)).rejects.toThrow(/approved_action_digest/);
    }
    await expect(sealReceipt(head, { ...(await draftFor(0, "requisition_created", keys)), synthetic: false as unknown as true }, keys.authority)).rejects.toThrow(/synthetic/);
    await expect(sealReceipt(head, { ...(await draftFor(0, "requisition_created", keys)), seq: 4 } as never, keys.authority)).rejects.toThrow(/must not set seq/);
    await expect(sealReceipt(head, { ...(await draftFor(0, "requisition_created", keys)), amount: { amount_minor: 1.5, currency: "USD" } }, keys.authority)).rejects.toThrow(/integer/);
    await expect(sealReceipt({ ...head, prev_hash: "B".repeat(43) }, await draftFor(0, "requisition_created", keys), keys.authority)).rejects.toThrow(/GENESIS/);
  });
});

describe("detached ES256 JWS pins", () => {
  async function signedReceipt() {
    const keys = await makeKeys();
    const { exported } = await honestChain(2, keys);
    return { keys, exported, receipt: exported.receipts[0] as Receipt };
  }

  const headers: [string, Record<string, unknown>][] = [
    ["alg none", { alg: "none", kid: RECEIPT_KID }],
    ["HS256", { alg: "HS256", kid: RECEIPT_KID }],
    ["jku", { alg: "ES256", kid: RECEIPT_KID, jku: "https://spendwrit-attacker.pages.dev/jwks.json" }],
    ["embedded jwk", { alg: "ES256", kid: RECEIPT_KID, jwk: { kty: "EC" } }],
    ["x5u", { alg: "ES256", kid: RECEIPT_KID, x5u: "https://spendwrit-attacker.pages.dev/x5u" }],
    ["crit", { alg: "ES256", kid: RECEIPT_KID, crit: ["exp"] }],
    ["unknown member", { alg: "ES256", kid: RECEIPT_KID, b64: false }],
    ["kid differs from the record", { alg: "ES256", kid: APPROVER_KID }]
  ];
  for (const [name, header] of headers) {
    it(`rejects a header with ${name}`, async () => {
      const { keys, receipt } = await signedReceipt();
      const signature = receipt.signature.jws.split("..")[1] as string;
      const outcome = await verifyDetached(`${text(header)}..${signature}`, receiptSigningPayload(receipt), keys.jwks, receipt.signature.kid, [RECEIPT_KID]);
      expect(outcome.ok).toBe(false);
    });
  }

  it("verifies a correct signature, also with a typ member, and only over the exact payload", async () => {
    const { keys, receipt } = await signedReceipt();
    expect(await verifyDetached(receipt.signature.jws, receiptSigningPayload(receipt), keys.jwks, RECEIPT_KID, [RECEIPT_KID])).toEqual({ ok: true });
    const typHeader = text({ alg: "ES256", kid: RECEIPT_KID, typ: "spendwrit-receipt+jws" });
    const input = new TextEncoder().encode(`${typHeader}.${b64uEncode(new TextEncoder().encode(receiptSigningPayload(receipt)))}`);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.authority.privateKey, input));
    expect(await verifyDetached(`${typHeader}..${b64uEncode(sig)}`, receiptSigningPayload(receipt), keys.jwks, RECEIPT_KID, [RECEIPT_KID])).toEqual({ ok: true });
    expect((await verifyDetached(receipt.signature.jws, `${receiptSigningPayload(receipt)} `, keys.jwks, RECEIPT_KID, [RECEIPT_KID])).ok).toBe(false);
  });

  it("rejects malformed tokens, non-64-byte signatures, unknown and ambiguous kids", async () => {
    const { keys, receipt } = await signedReceipt();
    const payload = receiptSigningPayload(receipt);
    const [header, signature] = receipt.signature.jws.split("..") as [string, string];
    for (const jws of [42, "", "a.b.c", `${header}.${text("x")}.${signature}`, `${header}..${signature.slice(0, -4)}`, `${header}..${signature}=`]) {
      expect((await verifyDetached(jws, payload, keys.jwks, RECEIPT_KID, [RECEIPT_KID])).ok).toBe(false);
    }
    expect((await verifyDetached(receipt.signature.jws, payload, { keys: [] }, RECEIPT_KID, [RECEIPT_KID])).ok).toBe(false);
    const dup = { keys: [...keys.jwks.keys, ...keys.jwks.keys] };
    expect(await verifyDetached(receipt.signature.jws, payload, dup, RECEIPT_KID, [RECEIPT_KID])).toMatchObject({ ok: false, detail: expect.stringMatching(/ambiguous/) });
  });

  it("receiptKids is required: a JWKS kid outside it can't sign receipts, and no kids fails closed", async () => {
    const keys = await makeKeys();
    const writer = new ReceiptChainWriter("chn_synthetic_test", keys.approver);
    await writer.append(await draftFor(0, "requisition_created", keys));
    const exported = exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" });
    // The approver key is in the JWKS, but only the receipt kid may sign receipts.
    const pinned = await verifyChain(exported, pins(keys));
    expect(pinned.valid).toBe(false);
    expect(pinned.first_break).toMatchObject({ index: 0, checks: ["signature"] });
    // No kids configured (a JS caller leaving them out, or an empty list): every signature fails.
    for (const options of [{ jwks: keys.jwks } as never, { jwks: keys.jwks, receiptKids: [], approverKids: [] }]) {
      const report = await verifyChain(exported, options);
      expect(report.valid).toBe(false);
      expect(report.receipt_checks.find((c) => c.check === "signature")).toMatchObject({ result: "fail", detail: expect.stringMatching(/no allowed kids/) });
    }
    // Only an explicit opt-in lets that kid sign.
    expect((await verifyChain(exported, { ...pins(keys), receiptKids: [APPROVER_KID] })).valid).toBe(true);
    const signed = await signedReceipt();
    const args = [signed.receipt.signature.jws, receiptSigningPayload(signed.receipt), signed.keys.jwks, RECEIPT_KID] as const;
    expect(await verifyDetached(...args, [RECEIPT_KID])).toEqual({ ok: true });
    expect(await verifyDetached(...args, undefined as never)).toMatchObject({ ok: false, detail: expect.stringMatching(/no allowed kids/) });
  });

  it("caches imported keys by JWKS content, so a JWKS changed in place serves its current key", async () => {
    const keys = await makeKeys();
    const other = await makeKeys();
    const payload = "synthetic payload";
    const jws = await signDetached(payload, other.authority);
    const jwks = { keys: [...keys.jwks.keys] };
    expect((await verifyDetached(jws, payload, jwks, RECEIPT_KID, [RECEIPT_KID])).ok).toBe(false);
    // Same object, key for the kid replaced (rotation in place): the new key is used, not a stale one.
    jwks.keys[0] = other.jwks.keys[0] as PublicJwk;
    expect(await verifyDetached(jws, payload, jwks, RECEIPT_KID, [RECEIPT_KID])).toEqual({ ok: true });
    jwks.keys[0] = keys.jwks.keys[0] as PublicJwk;
    expect((await verifyDetached(jws, payload, jwks, RECEIPT_KID, [RECEIPT_KID])).ok).toBe(false);
    // A different object with the same content verifies the same way.
    expect(await verifyDetached(jws, payload, { keys: [...other.jwks.keys] }, RECEIPT_KID, [RECEIPT_KID])).toEqual({ ok: true });
    // The cache key is the RFC 7638 thumbprint (RFC 7638 §3.1 example uses RSA; check the EC member set and order).
    const jwk = keys.jwks.keys[0] as PublicJwk;
    expect(await jwkThumbprint(jwk as never)).toBe(await sha256B64u(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`));
  });

  it("approver signatures are domain-separated: the payload is the fixed prefix plus the digest", async () => {
    const keys = await makeKeys();
    const digest = "6omp9Qpo2cP9ryrQqlFLFm2VIOg9VY7ZzdryvHWB-5k";
    expect(APPROVER_SIGNATURE_DOMAIN).toBe("spendwrit/approver_signature/v1:");
    expect(approverSigningPayload(digest)).toBe(`spendwrit/approver_signature/v1:${digest}`);
    const approval = await signApproval(digest, keys.approver, "inbox", "2027-01-12T17:00:00Z");
    expect(await verifyDetached(approval.jws, approverSigningPayload(digest), keys.jwks, APPROVER_KID, [APPROVER_KID])).toEqual({ ok: true });
    expect((await verifyDetached(approval.jws, digest, keys.jwks, APPROVER_KID, [APPROVER_KID])).ok).toBe(false);
    // A signature over the bare digest (no domain prefix) is refused in a chain.
    const draft = await draftFor(0, "approval_decided", keys, { approved_action_digest: digest, approver_signature: { ...approval, jws: await signDetached(digest, keys.approver) } });
    const writer = new ReceiptChainWriter("chn_synthetic_test", keys.authority);
    await writer.append(draft);
    const report = await verifyChain(exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), pins(keys));
    expect(report.first_break).toMatchObject({ index: 0, checks: ["approver_signature"] });
  });

  it("imports a private JWK as stored in a Worker secret and publishes only its public half", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const { signer, publicJwk } = await importEs256PrivateJwk(privateJwk, "authority-receipts-test-02");
    expect(publicJwk).not.toHaveProperty("d");
    expect(signer.privateKey.extractable).toBe(false);
    const jws = await signDetached("payload", signer);
    expect(await verifyDetached(jws, "payload", buildJwks([publicJwk]), "authority-receipts-test-02", ["authority-receipts-test-02"])).toEqual({ ok: true });
    await expect(importEs256PrivateJwk({ ...privateJwk, d: undefined }, "k")).rejects.toThrow();
  });
});

describe("JWKS publication", () => {
  it("builds a JWKS of public ES256 keys with whitelisted members, keeping rotated keys", async () => {
    const a = await exportPublicJwk((await generateEs256KeyPair()).publicKey, { kid: "authority-receipts-2027-01" });
    const b = await exportPublicJwk((await generateEs256KeyPair()).publicKey, { kid: "authority-receipts-2027-02" });
    const jwks = buildJwks([a, { ...b, extra: "dropped" } as PublicJwk]);
    expect(jwks.keys.map((k) => k.kid)).toEqual(["authority-receipts-2027-01", "authority-receipts-2027-02"]);
    expect(Object.keys(jwks.keys[1] as object).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
    expect(() => buildJwks([a, a])).toThrow(/duplicate kid/);
    expect(() => buildJwks([{ ...a, d: "secret" } as PublicJwk])).toThrow(/private member d/);
    expect(() => buildJwks([{ ...a, kid: undefined } as PublicJwk])).toThrow(/kid/);
    expect(() => buildJwks([{ kty: "OKP", crv: "Ed25519", x: a.x, kid: "ed" }])).toThrow(/P-256/);
    expect(() => buildJwks([])).toThrow();
  });

  it("serves the JWKS with the contract's content type and open CORS", async () => {
    const keys = await makeKeys();
    const res = jwksResponse(keys.jwks);
    expect(res.headers.get("content-type")).toBe(JWKS_CONTENT_TYPE);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual(keys.jwks);
    expect(jwksUriFor(ISSUER)).toBe(`${ISSUER}/.well-known/jwks.json`);
    expect(() => jwksUriFor("https://spendwrit-buyer.pages.dev/path" as never)).toThrow();
  });
});

describe("chain export", () => {
  it("refuses a non-contiguous run and picks the receipts for a request ID back to the genesis", async () => {
    const keys = await makeKeys();
    const { writer } = await honestChain(5, keys);
    const r = writer.receipts;
    expect(() => exportChain({ issuer: ISSUER, receipts: [r[0] as Receipt, r[2] as Receipt], exported_at: "2027-01-12T18:00:00Z" })).toThrow(/contiguous/);
    expect(() => exportChain({ issuer: ISSUER, receipts: [], exported_at: "2027-01-12T18:00:00Z" })).toThrow();
    const tagged = new ReceiptChainWriter("chn_synthetic_req", keys.authority);
    const other = "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
    await tagged.append(await draftFor(0, "requisition_created", keys));
    await tagged.append(await draftFor(1, "precheck_decided", keys, { request_id: other }));
    await tagged.append(await draftFor(2, "quotes_requested", keys));
    expect(receiptsForRequest(tagged.receipts, other)?.map((x) => x.seq)).toEqual([0, 1]);
    expect(receiptsForRequest(tagged.receipts, "00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });

  it("parses strictly: duplicate members and non-integer numbers are refused", async () => {
    const keys = await makeKeys();
    const { exported } = await honestChain(1, keys);
    const json = JSON.stringify(exported);
    expect(parseChainExport(json)).toEqual(exported);
    expect(() => parseChainExport(json.replace('"length":1', '"length":1,"length":2'))).toThrow();
    expect(() => parseChainExport(json.replace('"length":1', '"length":1.0'))).toThrow();
    expect(() => parseChainExport(json, 10)).toThrow(/larger/);
  });

  it("verifies a partial export against a trusted anchor, and flags a wrong anchor at the first receipt", async () => {
    const keys = await makeKeys();
    const { writer } = await honestChain(6, keys);
    const tail = exportChain({ issuer: ISSUER, receipts: writer.receipts.slice(3), exported_at: "2027-01-12T18:00:00Z" });
    assertSchema("chain-export", tail);
    expect((await verifyChain(tail, pins(keys))).first_break).toMatchObject({ index: 0 });
    // No trusted anchor: fail closed by default, since deleting the first receipts would go unnoticed.
    const unanchored = await verifyChain(tail, { ...pins(keys), expectGenesis: false });
    expect(unanchored).toMatchObject({ valid: false, anchored: false, diagnosis: "unanchored", reason_code: "RECEIPT_CHAIN_BROKEN" });
    expect(unanchored.breaks).toHaveLength(1);
    expect(unanchored.first_break).toMatchObject({ index: 0, checks: ["prev_link"] });
    // Explicit opt-in: accepted, but reported as not anchored.
    const optedIn = await verifyChain(tail, { ...pins(keys), expectGenesis: false, allowUnanchored: true });
    expect(optedIn).toMatchObject({ valid: true, anchored: false });
    expect(optedIn.receipt_checks.find((c) => c.index === 0 && c.check === "prev_link")?.result).toBe("skipped");
    // Dropping the tail's first receipt is still valid only under the opt-in, never by default.
    const shorter = exportChain({ issuer: ISSUER, receipts: writer.receipts.slice(4), exported_at: "2027-01-12T18:00:00Z" });
    expect((await verifyChain(shorter, { ...pins(keys), expectGenesis: false })).valid).toBe(false);
    expect((await verifyChain(exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), pins(keys))).anchored).toBe(true);
    const anchor = writer.receipts[2] as Receipt;
    expect(await verifyChain(tail, { ...pins(keys), expectGenesis: false, trustedPoints: [{ seq: 2, hash: anchor.hash }] })).toMatchObject({ valid: true, anchored: true });
    const wrong = await verifyChain(tail, { ...pins(keys), expectGenesis: false, trustedPoints: [{ seq: 2, hash: "B".repeat(43) }] });
    expect(wrong.first_break).toMatchObject({ index: 0, checks: ["prev_link"] });
  });

  it("checks checkpoints and external records against the receipts", async () => {
    const keys = await makeKeys();
    const { writer } = await honestChain(3, keys);
    const r = writer.receipts;
    const good = exportChain({
      issuer: ISSUER,
      receipts: r,
      exported_at: "2027-01-12T18:00:00Z",
      checkpoints: [{ seq: 2, hash: (r[2] as Receipt).hash, tsa: "https://tsa.example/tsr", token_b64: "AAAA" }],
      external_records: [{ receipt_id: (r[1] as Receipt).receipt_id, source: "stripe", ref: "evt_synthetic_000001" }]
    });
    assertSchema("chain-export", good);
    const report = await verifyChain(good, pins(keys));
    expect(report.valid).toBe(true);
    expect(report.export_checks.find((c) => c.check === "tsa_checkpoint")?.result).toBe("skipped");
    const bad: ChainExport = { ...good, checkpoints: [{ seq: 1, hash: (r[2] as Receipt).hash, tsa: "https://tsa.example/tsr", token_b64: "AAAA" }] };
    expect((await verifyChain(bad, pins(keys))).first_break).toMatchObject({ scope: "export", checks: ["checkpoints"] });
  });

  it("pins issuer and chain_id when asked", async () => {
    const keys = await makeKeys();
    const { exported } = await honestChain(2, keys);
    expect((await verifyChain(exported, { ...pins(keys), expectedIssuer: "https://spendwrit-verifier.pages.dev" })).first_break?.checks).toEqual(["issuer"]);
    expect((await verifyChain(exported, { ...pins(keys), expectedChainId: "chn_other" })).first_break?.checks).toEqual(["chain_id"]);
  });
});

describe("fail closed on any input", () => {
  it("never throws and never reports valid for arbitrary JSON", async () => {
    const keys = await makeKeys();
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.jsonValue(), fc.record({ receipts: fc.array(fc.jsonValue(), { maxLength: 4 }) })), async (value) => {
        const report = await verifyChain(value, pins(keys));
        expect(report.valid).toBe(false);
      }),
      { numRuns: 300 }
    );
  });

  it("refuses an export over the size limit before doing any crypto", async () => {
    const keys = await makeKeys();
    const { exported } = await honestChain(3, keys);
    const report = await verifyChain(exported, { ...pins(keys), maxReceipts: 2 });
    expect(report).toMatchObject({ valid: false, length: 0, first_break: { scope: "export", checks: ["shape"] } });
  });
});

describe("the sanctions list on a receipt", () => {
  const list = { source: "OFAC_SDN", status: "current", list_date: "2027-01-11", checked_at: "2027-01-12T06:00:00Z", digest: "6omp9Qpo2cP9ryrQqlFLFm2VIOg9VY7ZzdryvHWB-5k" } as const;
  async function verdict(overrides: Partial<Receipt>, event: Receipt["event"] = "quote_received") {
    const keys = await makeKeys();
    const writer = new ReceiptChainWriter("chn_synthetic_test", keys.authority);
    await writer.append(await draftFor(0, event, keys, overrides));
    const exported = exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z", external_records: [] });
    return verifyChain(exported, { ...pins(keys), expectedIssuer: ISSUER });
  }
  const check = (r: Awaited<ReturnType<typeof verdict>>) => r.receipt_checks.find((c) => c.check === "sanctions_list")!.result;
  const cleared = [{ check: "vendor.sanctions_list", result: "pass" as const, reason_code: "OFAC_CLEAR" as const }];

  it("passes a supplier cleared on a fresh list, and a receipt from before the check", async () => {
    const fresh = await verdict({ sanctions_list: list, reason_codes: ["OFAC_CLEAR"] });
    expect([fresh.valid, check(fresh)]).toEqual([true, "pass"]);
    const old = await verdict({ reason_codes: ["OFAC_CLEAR"] });
    expect([old.valid, check(old)]).toEqual([true, "skipped"]);
    // Not cleared: a person decided, whatever state the list was in.
    expect((await verdict({ sanctions_list: { source: "OFAC_SDN", status: "missing" }, reason_codes: ["OFAC_LIST_UNAVAILABLE"] })).valid).toBe(true);
  });

  it.each<[string, Partial<Receipt>, Receipt["event"]?]>([
    ["cleared with no list", { sanctions_list: { source: "OFAC_SDN", status: "missing" }, reason_codes: ["OFAC_CLEAR"] }],
    ["cleared with an old list", { sanctions_list: { ...list, checked_at: "2027-01-10T16:59:59Z" }, reason_codes: ["OFAC_CLEAR"] }],
    ["cleared with an old list, said only in a check", { sanctions_list: { ...list, status: "too_old" }, checks: cleared }],
    ["cleared on a list read later", { sanctions_list: { ...list, checked_at: "2027-01-12T17:00:01Z" }, checks: cleared }],
    ["chosen although listed", { sanctions_list: list, reason_codes: ["OFAC_MATCH"], outcome: "NEEDS_MANAGER" }, "award_made"]
  ])("fails a supplier %s, even under a genuine signature", async (_, overrides, event) => {
    const report = await verdict(overrides, event);
    expect([report.valid, check(report)]).toEqual([false, "fail"]);
    expect(report.first_break).toMatchObject({ checks: ["sanctions_list"], fields: ["sanctions_list"] });
  });
});
