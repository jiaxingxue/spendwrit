/**
 * Test helpers. Every key here is generated in memory at test time and never written anywhere
 * (CI's secret scan fails on committed private JWKs). All data is synthetic.
 */
import type { PublicJwk } from "@spendwrit/contracts";
import { exportPublicJwk, generateEs256KeyPair } from "../src/jws.js";
import type { SqlStorageLike } from "../src/nonce-ledger.js";

export interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: PublicJwk;
}

export async function makeKey(kid: string): Promise<TestKey> {
  const pair = await generateEs256KeyPair();
  return { kid, privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk: await exportPublicJwk(pair.publicKey, { kid }) };
}

export interface TestKeys {
  issuer: TestKey;
  holder: TestKey;
  supplier: TestKey;
  owner: TestKey;
  agent: TestKey;
}

export async function makeKeys(): Promise<TestKeys> {
  return {
    issuer: await makeKey("authority-mandates-2027-01"),
    holder: await makeKey("buyer-holder-2027-01"),
    supplier: await makeKey("supplier-a-2027-01"),
    owner: await makeKey("owner-jun-2027-01"),
    agent: await makeKey("agent-flour-2026-12")
  };
}

/** SqlStorageLike over node:sqlite (DatabaseSync), mimicking Durable Object ctx.storage.sql. */
export async function nodeSqlStorage(): Promise<SqlStorageLike> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      if (/^\s*(select)/i.test(query)) {
        const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const info = statement.run(...(bindings as never[]));
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    }
  };
}

export const SYNTHETIC = {
  buyerOrigin: "https://spendwrit-buyer.pages.dev",
  supplierOrigin: "https://spendwrit-supplier-a.pages.dev",
  supplierMerchantId: "spendwrit-supplier-a",
  now: 1799775720
} as const;

/** A synthetic UCP checkout (Supplier A, 20 chairs at $239.04), unsigned. */
export function chairsCheckout(): Record<string, unknown> {
  return {
    ucp: { version: "2026-08-25" },
    id: "chk_synthetic_a_0001",
    status: "ready_for_complete",
    currency: "USD",
    line_items: [
      {
        id: "li_1",
        item: { id: "A-CHAIR-ERGO-220", title: "ErgoLine 220 ergonomic chair, lumbar support", price: 23904 },
        quantity: 20,
        totals: [
          { type: "subtotal", amount: 478080 },
          { type: "total", amount: 478080 }
        ]
      }
    ],
    totals: [
      { type: "subtotal", amount: 478080 },
      { type: "tax", amount: 0 },
      { type: "total", amount: 478080 }
    ],
    links: [{ type: "terms_of_service", url: "https://spendwrit-supplier-a.pages.dev/terms" }],
    expires_at: "2027-01-12T23:41:00Z"
  };
}

export const CLOSED_CLAIMS = {
  mandate_id: "mdc_chairs_0001",
  request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
  quote_hash: "4dk0kZYBH0Af3LQH2XoClK9j2pMXWq0XflDdyZgydKo",
  policy_decision_digest: "QhynjieWj98QBHvjTpM2J5CQ1bmLx2RbOjdSVkRCbj4",
  approver_signature_ref: { receipt_id: "rcpt_approval_0001", kid: "approver-mika-2027-01", method: "inbox" }
} as const;
