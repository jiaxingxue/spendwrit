import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ChainExport, PublicJwk, Receipt } from "@spendwrit/contracts";
import { b64uEncode, exportPublicJwk, generateEs256KeyPair } from "@spendwrit/mandates";
import { exportChain, parseChainExport, receiptsForRequest } from "./export.js";
import { JWKS_CONTENT_TYPE, buildJwks, jwksResponse, jwksUriFor } from "./jwks.js";
import { importEs256PrivateJwk, signDetached, verifyDetached } from "./jws.js";
import { GENESIS_PREV_HASH, ReceiptChainWriter, ReceiptError, genesisHead, receiptSigningPayload, sealReceipt } from "./record.js";
import { APPROVER_KID, ISSUER, RECEIPT_KID, assertSchema, draftFor, honestChain, makeKeys } from "./test-support.js";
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
      const outcome = await verifyDetached(`${text(header)}..${signature}`, receiptSigningPayload(receipt), keys.jwks, receipt.signature.kid);
      expect(outcome.ok).toBe(false);
    });
  }

  it("verifies a correct signature, also with a typ member, and only over the exact payload", async () => {
    const { keys, receipt } = await signedReceipt();
    expect(await verifyDetached(receipt.signature.jws, receiptSigningPayload(receipt), keys.jwks, RECEIPT_KID)).toEqual({ ok: true });
    const typHeader = text({ alg: "ES256", kid: RECEIPT_KID, typ: "spendwrit-receipt+jws" });
    const input = new TextEncoder().encode(`${typHeader}.${b64uEncode(new TextEncoder().encode(receiptSigningPayload(receipt)))}`);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.authority.privateKey, input));
    expect(await verifyDetached(`${typHeader}..${b64uEncode(sig)}`, receiptSigningPayload(receipt), keys.jwks, RECEIPT_KID)).toEqual({ ok: true });
    expect((await verifyDetached(receipt.signature.jws, `${receiptSigningPayload(receipt)} `, keys.jwks, RECEIPT_KID)).ok).toBe(false);
  });

  it("rejects malformed tokens, non-64-byte signatures, unknown and ambiguous kids", async () => {
    const { keys, receipt } = await signedReceipt();
    const payload = receiptSigningPayload(receipt);
    const [header, signature] = receipt.signature.jws.split("..") as [string, string];
    for (const jws of [42, "", "a.b.c", `${header}.${text("x")}.${signature}`, `${header}..${signature.slice(0, -4)}`, `${header}..${signature}=`]) {
      expect((await verifyDetached(jws, payload, keys.jwks, RECEIPT_KID)).ok).toBe(false);
    }
    expect((await verifyDetached(receipt.signature.jws, payload, { keys: [] }, RECEIPT_KID)).ok).toBe(false);
    const dup = { keys: [...keys.jwks.keys, ...keys.jwks.keys] };
    expect(await verifyDetached(receipt.signature.jws, payload, dup, RECEIPT_KID)).toMatchObject({ ok: false, detail: expect.stringMatching(/ambiguous/) });
  });

  it("receiptKids stops an approver key from signing receipts", async () => {
    const keys = await makeKeys();
    const writer = new ReceiptChainWriter("chn_synthetic_test", keys.approver);
    await writer.append(await draftFor(0, "requisition_created", keys));
    const exported = exportChain({ issuer: ISSUER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" });
    expect((await verifyChain(exported, { jwks: keys.jwks })).valid).toBe(true);
    const pinned = await verifyChain(exported, { jwks: keys.jwks, receiptKids: [RECEIPT_KID] });
    expect(pinned.first_break).toMatchObject({ index: 0, checks: ["signature"] });
  });

  it("imports a private JWK as stored in a Worker secret and publishes only its public half", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const { signer, publicJwk } = await importEs256PrivateJwk(privateJwk, "authority-receipts-test-02");
    expect(publicJwk).not.toHaveProperty("d");
    expect(signer.privateKey.extractable).toBe(false);
    const jws = await signDetached("payload", signer);
    expect(await verifyDetached(jws, "payload", buildJwks([publicJwk]), "authority-receipts-test-02")).toEqual({ ok: true });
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
    expect((await verifyChain(tail, { jwks: keys.jwks })).first_break).toMatchObject({ index: 0 });
    const unanchored = await verifyChain(tail, { jwks: keys.jwks, expectGenesis: false });
    expect(unanchored.valid).toBe(true);
    expect(unanchored.receipt_checks.find((c) => c.index === 0 && c.check === "prev_link")?.result).toBe("skipped");
    const anchor = writer.receipts[2] as Receipt;
    expect((await verifyChain(tail, { jwks: keys.jwks, expectGenesis: false, trustedPoints: [{ seq: 2, hash: anchor.hash }] })).valid).toBe(true);
    const wrong = await verifyChain(tail, { jwks: keys.jwks, expectGenesis: false, trustedPoints: [{ seq: 2, hash: "B".repeat(43) }] });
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
    const report = await verifyChain(good, { jwks: keys.jwks });
    expect(report.valid).toBe(true);
    expect(report.export_checks.find((c) => c.check === "tsa_checkpoint")?.result).toBe("skipped");
    const bad: ChainExport = { ...good, checkpoints: [{ seq: 1, hash: (r[2] as Receipt).hash, tsa: "https://tsa.example/tsr", token_b64: "AAAA" }] };
    expect((await verifyChain(bad, { jwks: keys.jwks })).first_break).toMatchObject({ scope: "export", checks: ["checkpoints"] });
  });

  it("pins issuer and chain_id when asked", async () => {
    const keys = await makeKeys();
    const { exported } = await honestChain(2, keys);
    expect((await verifyChain(exported, { jwks: keys.jwks, expectedIssuer: "https://spendwrit-verifier.pages.dev" })).first_break?.checks).toEqual(["issuer"]);
    expect((await verifyChain(exported, { jwks: keys.jwks, expectedChainId: "chn_other" })).first_break?.checks).toEqual(["chain_id"]);
  });
});

describe("fail closed on any input", () => {
  it("never throws and never reports valid for arbitrary JSON", async () => {
    const keys = await makeKeys();
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.jsonValue(), fc.record({ receipts: fc.array(fc.jsonValue(), { maxLength: 4 }) })), async (value) => {
        const report = await verifyChain(value, { jwks: keys.jwks });
        expect(report.valid).toBe(false);
      }),
      { numRuns: 300 }
    );
  });

  it("refuses an export over the size limit before doing any crypto", async () => {
    const keys = await makeKeys();
    const { exported } = await honestChain(3, keys);
    const report = await verifyChain(exported, { jwks: keys.jwks, maxReceipts: 2 });
    expect(report).toMatchObject({ valid: false, length: 0, first_break: { scope: "export", checks: ["shape"] } });
  });
});
