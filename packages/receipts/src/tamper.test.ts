/**
 * Tamper detection and location (build plan WS3 acceptance: "any single-field edit detected and
 * located"). Exhaustive over every field of every receipt in a chain that covers every event kind
 * with optional members, then property tests (fast-check) over chain length, position, field and
 * value for edits, deletions, reorderings and insertions.
 */
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import type { ChainExport, Receipt } from "@spendwrit/contracts";
import { generateEs256KeyPair } from "@spendwrit/mandates";
import { receiptSigningPayload, sealReceipt, receiptHash } from "./record.js";
import { signDetached } from "./jws.js";
import { arbSalt, getAt, honestChain, leafPaths, makeKeys, mutateValue, pins, setAt, type TestKeys } from "./test-support.js";
import { verifyChain, type ChainVerification } from "./verify.js";

let keys: TestKeys;
const chains = new Map<number, ChainExport>();
const MAX_LENGTH = 8;

beforeAll(async () => {
  keys = await makeKeys();
  for (let n = 1; n <= 14; n += 1) chains.set(n, (await honestChain(n, keys)).exported);
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function chainOf(n: number): ChainExport {
  return clone(chains.get(n) as ChainExport);
}

const verify = (exported: unknown): Promise<ChainVerification> => verifyChain(exported, pins(keys));

/** Fields that the break must name exactly when the edit is to that top-level member. */
const EXACT: Record<string, string> = { hash: "hash", signature: "signature", seq: "seq", prev_hash: "prev_hash" };

function expectLocatedAt(report: ChainVerification, index: number, field: string): void {
  expect(report.valid).toBe(false);
  expect(report.reason_code).toBe("RECEIPT_CHAIN_BROKEN");
  expect(report.first_break).toMatchObject({ scope: "receipt", index });
  const fields = report.first_break?.fields ?? [];
  const exact = EXACT[field];
  if (exact) expect(fields, `edit of ${field}`).toContain(exact);
  else expect(fields.includes(field) || fields.includes("signed content"), `edit of ${field} → ${fields.join(",")}`).toBe(true);
  expect(report.diagnosis).toBe("edited");
}

// The exhaustive walk verifies ~900 tampered 14-receipt chains (ES256 each); it
// takes ~4.5 s locally and over 5 s on CI runners, so it needs more than
// Vitest's 5 s default. Assertions are unchanged.
describe("single-field edits: exhaustive over every field of every receipt", { timeout: 60_000 }, () => {
  it("detects and locates a value edit of every leaf of every receipt (all 14 event kinds)", async () => {
    const base = chainOf(14);
    let edits = 0;
    for (let index = 0; index < base.receipts.length; index += 1) {
      for (const path of leafPaths(base.receipts[index])) {
        for (const salt of [0, 5]) {
          const tampered = clone(base);
          const receipt = tampered.receipts[index] as unknown;
          setAt(receipt, path, mutateValue(getAt(receipt, path), salt));
          expectLocatedAt(await verify(tampered), index, String(path[0]));
          edits += 1;
        }
      }
    }
    // 14 receipts, each with ~30 leaves; guard against the walk silently shrinking.
    expect(edits).toBeGreaterThan(14 * 2 * 25);
  });

  it("detects and locates removing or adding a member at every receipt", async () => {
    const base = chainOf(14);
    for (let index = 0; index < base.receipts.length; index += 1) {
      for (const key of Object.keys(base.receipts[index] as object)) {
        const tampered = clone(base);
        delete (tampered.receipts[index] as unknown as Record<string, unknown>)[key];
        const report = await verify(tampered);
        expectLocatedAt(report, index, key);
      }
      const added = clone(base);
      (added.receipts[index] as unknown as Record<string, unknown>).note = "synthetic extra member";
      expectLocatedAt(await verify(added), index, "note");
    }
  });

  it("detects and locates an edit to every checkable envelope member", async () => {
    const base = chainOf(4);
    const edits: [string, unknown][] = [
      ["chain_id", "chn_other_chain"],
      ["from_seq", 1],
      ["length", 5],
      ["head_hash", base.receipts[2]?.hash],
      ["issuer", "https://spendwrit-attacker.pages.dev"],
      ["jwks_uri", "https://spendwrit-attacker.pages.dev/.well-known/jwks.json"],
      ["format", "other"],
      ["format_version", "2"],
      ["contract_version", "1.0.1"],
      ["synthetic", false],
      ["exported_at", "2020-01-01T00:00:00Z"],
      ["external_records", [{ receipt_id: "rcpt_not_in_chain", source: "stripe", ref: "evt_synthetic_01" }]],
      ["checkpoints", [{ seq: 9, hash: base.receipts[3]?.hash, tsa: "https://tsa.example", token_b64: "AAAA" }]]
    ];
    for (const [member, value] of edits) {
      const tampered = clone(base) as unknown as Record<string, unknown>;
      tampered[member] = value;
      const report = await verify(tampered);
      expect(report.valid, member).toBe(false);
      expect(report.breaks.every((b) => b.scope === "export"), member).toBe(true);
      expect(report.first_break?.fields, member).toContain(member);
      expect(report.diagnosis, member).toBe(member === "checkpoints" ? "deleted" : "edited");
    }
  });
});

describe("property tests", () => {
  const arbChainLength = fc.integer({ min: 1, max: MAX_LENGTH });

  it("any value edit of any field of any receipt is detected and located", async () => {
    await fc.assert(
      fc.asyncProperty(arbChainLength, fc.nat(), fc.nat(), arbSalt, async (n, i, p, salt) => {
        const tampered = chainOf(n);
        const index = i % n;
        const receipt = tampered.receipts[index] as unknown;
        const paths = leafPaths(receipt);
        const path = paths[p % paths.length] as (string | number)[];
        setAt(receipt, path, mutateValue(getAt(receipt, path), salt));
        expectLocatedAt(await verify(tampered), index, String(path[0]));
      }),
      { numRuns: 300 }
    );
  });

  it("an edit that also recomputes the hash (no key) is located by the signature, and the next link breaks", async () => {
    await fc.assert(
      fc.asyncProperty(arbChainLength, fc.nat(), fc.nat(), arbSalt, async (n, i, p, salt) => {
        const tampered = chainOf(n);
        const index = i % n;
        const receipt = tampered.receipts[index] as Receipt;
        const paths = leafPaths(receipt).filter((path) => path[0] !== "hash" && path[0] !== "signature");
        const path = paths[p % paths.length] as (string | number)[];
        setAt(receipt, path, mutateValue(getAt(receipt, path), salt));
        receipt.hash = await receiptHash(receipt);
        if (index === n - 1) tampered.head_hash = receipt.hash;
        const report = await verify(tampered);
        expect(report.valid).toBe(false);
        expect(report.first_break).toMatchObject({ scope: "receipt", index });
        expect(report.first_break?.checks).toContain("signature");
        if (index < n - 1) expect(report.breaks.find((b) => b.index === index + 1)?.checks).toContain("prev_link");
      }),
      { numRuns: 150 }
    );
  });

  it("rewriting the rest of the chain after an edit (re-hash and re-link, no key) is still located at the edit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: MAX_LENGTH }), fc.nat(), arbSalt, async (n, i, salt) => {
        const tampered = chainOf(n);
        const index = i % n;
        const edited = tampered.receipts[index] as Receipt;
        edited.amount = { amount_minor: (edited.amount?.amount_minor ?? 0) + 1 + (salt % 1000), currency: "USD" };
        let prev = index === 0 ? edited.prev_hash : (tampered.receipts[index - 1] as Receipt).hash;
        for (let k = index; k < n; k += 1) {
          const r = tampered.receipts[k] as Receipt;
          r.prev_hash = prev;
          r.hash = await receiptHash(r);
          prev = r.hash;
        }
        tampered.head_hash = prev;
        const report = await verify(tampered);
        expect(report.first_break).toMatchObject({ scope: "receipt", index, checks: ["signature"], fields: ["signature"] });
        expect(report.breaks.filter((b) => b.scope === "receipt").map((b) => b.index)).toEqual(Array.from({ length: n - index }, (_, k) => index + k));
      }),
      { numRuns: 60 }
    );
  });

  it("swapping two receipts is detected, located at the first moved position and diagnosed as reordered", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: MAX_LENGTH }), fc.nat(), fc.nat(), async (n, a, b) => {
        const i = a % n;
        let j = b % n;
        if (j === i) j = (i + 1) % n;
        const [lo, hi] = i < j ? [i, j] : [j, i];
        const tampered = chainOf(n);
        const moved = tampered.receipts[lo] as Receipt;
        tampered.receipts[lo] = tampered.receipts[hi] as Receipt;
        tampered.receipts[hi] = moved;
        const report = await verify(tampered);
        expect(report.valid).toBe(false);
        expect(report.first_break).toMatchObject({ scope: "receipt", index: lo, fields: [] });
        expect(report.diagnosis).toBe("reordered");
      }),
      { numRuns: 150 }
    );
  });

  it("deleting a receipt is detected, located at the gap and diagnosed as deleted (envelope left alone or fixed up)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: MAX_LENGTH }), fc.nat(), fc.boolean(), async (n, i, fixEnvelope) => {
        const index = i % n;
        const tampered = chainOf(n);
        tampered.receipts.splice(index, 1);
        if (fixEnvelope) {
          tampered.length = n - 1;
          tampered.head_hash = (tampered.receipts[n - 2] as Receipt).hash;
        }
        const report = await verify(tampered);
        if (index === n - 1 && fixEnvelope) {
          // Truncating the head and rewriting the envelope leaves a valid shorter chain: only a
          // trusted point (a verified TSA checkpoint or a head seen before) catches it.
          expect(report.valid).toBe(true);
          const head = chainOf(n).receipts[n - 1] as Receipt;
          const anchored = await verifyChain(tampered, { ...pins(keys), trustedPoints: [{ seq: head.seq, hash: head.hash }] });
          expect(anchored.valid).toBe(false);
          expect(anchored.first_break).toMatchObject({ scope: "export", checks: ["trusted_point"] });
          expect(anchored.diagnosis).toBe("deleted");
          return;
        }
        expect(report.valid).toBe(false);
        if (index === n - 1) {
          expect(report.first_break?.scope).toBe("export");
          expect(report.breaks.map((b) => b.checks[0])).toEqual(expect.arrayContaining(["length", "head_hash"]));
        } else {
          expect(report.first_break).toMatchObject({ scope: "receipt", index, fields: [] });
        }
        expect(report.diagnosis).toBe("deleted");
      }),
      { numRuns: 150 }
    );
  });

  it("inserting a copy of an existing receipt is detected, located at the copy and diagnosed as inserted", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: MAX_LENGTH }), fc.nat(), fc.nat(), async (n, a, b) => {
        const at = a % (n + 1);
        const source = b % n;
        const tampered = chainOf(n);
        tampered.receipts.splice(at, 0, clone(tampered.receipts[source] as Receipt));
        const report = await verify(tampered);
        expect(report.valid).toBe(false);
        // A copy placed directly before its original is indistinguishable from it; the second of the
        // two identical receipts is then the one out of place.
        const expected = source === at ? at + 1 : at;
        expect(report.first_break).toMatchObject({ scope: "receipt", index: expected });
        expect(report.diagnosis).toBe("inserted");
      }),
      { numRuns: 150 }
    );
  });

  it("inserting a forged receipt (linked and hashed correctly, signed with another key under the authority kid) is located at the forgery", async () => {
    const attacker = await generateEs256KeyPair();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: MAX_LENGTH }), fc.nat(), fc.boolean(), async (n, a, renumber) => {
        const at = a % (n + 1);
        const tampered = chainOf(n);
        const prev_hash = at === 0 ? "A".repeat(43) : (tampered.receipts[at - 1] as Receipt).hash;
        const template = tampered.receipts[Math.min(at, n - 1)] as Receipt;
        const { chain_id: _c, seq: _s, prev_hash: _p, hash: _h, signature: _sig, ...draft } = clone(template);
        void [_c, _s, _p, _h, _sig];
        draft.receipt_id = "rcpt_forged_000001";
        draft.amount = { amount_minor: 1, currency: "USD" };
        const forged = await sealReceipt({ chain_id: tampered.chain_id, next_seq: at, prev_hash }, draft, { kid: keys.authority.kid, privateKey: attacker.privateKey });
        tampered.receipts.splice(at, 0, forged);
        if (renumber) {
          // Re-number and re-link everything after the forgery as well (still without the key).
          let prev = forged.hash;
          for (let k = at + 1; k < tampered.receipts.length; k += 1) {
            const r = tampered.receipts[k] as Receipt;
            r.seq = k;
            r.prev_hash = prev;
            r.hash = await receiptHash(r);
            prev = r.hash;
          }
          tampered.length = n + 1;
          tampered.head_hash = prev;
        }
        const report = await verify(tampered);
        expect(report.valid).toBe(false);
        expect(report.first_break).toMatchObject({ scope: "receipt", index: at, checks: ["signature"], fields: ["signature"] });
        if (!renumber) expect(report.diagnosis).toBe("inserted");
      }),
      { numRuns: 100 }
    );
  });

  it("an honest chain of any length verifies, and each receipt's signature covers exactly its JCS bytes", async () => {
    await fc.assert(
      fc.asyncProperty(arbChainLength, async (n) => {
        const exported = chainOf(n);
        const report = await verify(exported);
        expect(report).toMatchObject({ valid: true, diagnosis: "intact", length: n, head_hash: exported.head_hash });
        const last = exported.receipts[n - 1] as Receipt;
        const resigned = await signDetached(receiptSigningPayload(last), keys.authority);
        expect(resigned.split("..")[0]).toBe(last.signature.jws.split("..")[0]);
      }),
      { numRuns: 20 }
    );
  });
});
