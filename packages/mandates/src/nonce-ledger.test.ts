import { describe, expect, it } from "vitest";
import { nodeSqlStorage } from "../test/helpers.js";
import { InMemoryNonceStore, NonceLedger, NonceLedgerClient, SqlNonceStore, type DurableObjectStateLike, type NonceLedgerPort } from "./nonce-ledger.js";

const NONCE = "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtY2hhaXJzLTAwMDE";
const NOW = 1799775720;
const entry = { nonce: NONCE, mandate_id: "mdc_chairs_0001", expires_at: NOW + 1800, now: NOW };

async function fakeState(): Promise<DurableObjectStateLike & { alarmAt: number | null }> {
  const state = {
    alarmAt: null as number | null,
    storage: {
      sql: await nodeSqlStorage(),
      async setAlarm(at: number) {
        state.alarmAt = at;
      },
      async getAlarm() {
        return state.alarmAt;
      }
    }
  };
  return state;
}

/** A stub whose fetch reaches the Durable Object in-process, as the runtime would. */
function stubFor(ledger: NonceLedger) {
  return { fetch: (input: string, init?: RequestInit) => ledger.fetch(new Request(input, init)) };
}

const ports: [string, () => Promise<NonceLedgerPort>][] = [
  ["InMemoryNonceStore", async () => new InMemoryNonceStore()],
  ["SqlNonceStore (SQLite)", async () => new SqlNonceStore(await nodeSqlStorage())],
  ["NonceLedger Durable Object via NonceLedgerClient", async () => new NonceLedgerClient(stubFor(new NonceLedger(await fakeState())))]
];

describe.each(ports)("%s", (_name, make) => {
  it("consumes once and reports every later attempt as a replay", async () => {
    const port = await make();
    expect(await port.isConsumed(NONCE)).toBe(false);
    expect((await port.consume(entry)).consumed).toBe(true);
    expect(await port.isConsumed(NONCE)).toBe(true);
    const replay = await port.consume({ ...entry, mandate_id: "mdc_other_0001" });
    expect(replay).toMatchObject({ consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", mandate_id: "mdc_chairs_0001" });
  });

  it("lets exactly one of many concurrent consumers win", async () => {
    const port = await make();
    const results = await Promise.all(Array.from({ length: 16 }, () => port.consume(entry)));
    expect(results.filter((r) => r.consumed)).toHaveLength(1);
  });

  it("refuses malformed input", async () => {
    const port = await make();
    await expect(port.consume({ ...entry, nonce: "short" })).rejects.toThrow();
    await expect(port.consume({ ...entry, mandate_id: "x" })).rejects.toThrow();
  });
});

describe("SqlNonceStore retention and the Durable Object surface", () => {
  it("purges only rows past exp + retention", async () => {
    const store = new SqlNonceStore(await nodeSqlStorage(), () => NOW, 100);
    store.consumeSync(entry);
    expect(store.purgeExpired(NOW + 1800 + 100)).toBe(0);
    expect(store.purgeExpired(NOW + 1800 + 101)).toBe(1);
    expect(await store.isConsumed(NONCE)).toBe(false);
  });

  it("answers 409 on replay, 400 on bad input, 404 elsewhere, and schedules a cleanup alarm", async () => {
    const state = await fakeState();
    const ledger = new NonceLedger(state);
    const post = (body: unknown) => ledger.fetch(new Request("https://nonce-ledger/consume", { method: "POST", body: JSON.stringify(body) }));
    expect((await post({ nonce: NONCE, mandate_id: "mdc_chairs_0001", expires_at: NOW + 1800 })).status).toBe(200);
    expect((await post({ nonce: NONCE, mandate_id: "mdc_chairs_0001", expires_at: NOW + 1800 })).status).toBe(409);
    expect((await post({ nonce: "bad", mandate_id: "mdc_chairs_0001", expires_at: NOW })).status).toBe(400);
    expect((await ledger.fetch(new Request("https://nonce-ledger/status?nonce=bad"))).status).toBe(400);
    expect((await ledger.fetch(new Request("https://nonce-ledger/other"))).status).toBe(404);
    expect(state.alarmAt).not.toBeNull();
    await ledger.alarm();
  });

  it("client fails closed when the ledger errors", async () => {
    const client = new NonceLedgerClient({ fetch: async () => new Response("boom", { status: 500 }) });
    await expect(client.consume(entry)).rejects.toThrow();
    await expect(client.isConsumed(NONCE)).rejects.toThrow();
  });
});
