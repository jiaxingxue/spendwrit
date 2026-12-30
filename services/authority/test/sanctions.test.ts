/** The sanctions check: the matcher, reading the Treasury's files, and what each result does to a purchase. Every listed name is invented. */
import { describe, expect, it } from "vitest";
import { MATCHER_VERSION } from "../src/sanctions-match.js";
import { FILES, Sanctions } from "../src/sanctions.js";
import { CHAIRS, harness, MANAGER, requestId, STAPLER, T0, type HarnessOptions } from "./harness.js";
import { compare, loadList, SYNTHETIC_LIST } from "./sanctions-support.js";
import { migratedDb } from "./sqlite-d1.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;

describe("comparing names", () => {
  it.each([
    ["Zzyzx Imaginary Holdings Ltd", "ZZYZX IMAGINARY HOLDINGS LTD."],
    ["Zzyzx Imaginary Holdings Ltd (synthetic)", "zzyzx  imaginary-holdings, ltd"],
    ["Placeholder Q. Example", "EXAMPLE, Placeholder Q."],
    ["Çedilla Éxample GmbH", "CEDILLA EXAMPLE GMBH"]
  ])("%s is %s", (name, entry) => {
    expect(compare(name, ["UNRELATED SYNTHETIC ENTRY", entry])).toEqual({ result: "match", entries: [900_002] });
  });

  it.each([
    ["another legal form", "Zzyzx Imaginary Holdings GmbH", "ZZYZX IMAGINARY HOLDINGS LTD"],
    ["no legal form", "Zzyzx Imaginary Holdings", "ZZYZX IMAGINARY HOLDINGS LTD"],
    ["a misspelling", "Zzyzx Imagniary Holdngs Ltd", "ZZYZX IMAGINARY HOLDINGS LTD"],
    ["words run together", "Zzyzx ImaginaryHoldings Ltd", "ZZYZX IMAGINARY HOLDINGS LTD"],
    ["extra words", "Zzyzx Imaginary Holdings Office Supplies", "ZZYZX IMAGINARY HOLDINGS LTD"],
    ["one telling word", "Zzyzxco Trading", "ZZYZXCO"],
    ["one telling word, not the first", "Trading Zzyzxco", "ZZYZXCO"],
    ["a leading The", "The Zzyzxco Company", "ZZYZXCO"],
    ["a word split in two", "Qo-Vexim", "QOVEXIM"],
    ["a word split in two and another word", "Qo Vexim Trading", "QOVEXIM"],
    ["the same the other way round", "Qovexim", "QO VEXIM TRADING"],
    ["split here, and another word there", "Qo Vexim", "QOVEXIM GLOBAL SHIPPING"],
    ["split there, and another word here", "Qovexim Supplies", "THE QO VEXIM LTD"],
    ["one letter in a short name", "Zylqa", "ZILQA"],
    ["a typo and another ending", "Zzyzx Imaginary Supplies", "ZZYZX IMAGNARY SUPPLY"],
    ["other word order and a misspelling", "Holdngs Imaginary Zzyzx", "ZZYZX IMAGINARY HOLDINGS LTD"]
  ])("%s is a near match", (_, name, entry) => {
    expect(compare(name, [entry])).toEqual({ result: "grey_band", entries: [900_001] });
  });

  it("does not raise a flag over ordinary shared words, and never clears a name it can't read", () => {
    for (const s of ["Supplier A Office Furniture (synthetic)", "Supplier B IT Equipment (synthetic)", "Supplier C General Supplies (synthetic)"]) {
      expect(compare(s, [...SYNTHETIC_LIST, "GENERAL IMAGINARY COMPANY", "IT", "SUPPLY", "OFFICE OF PLACEHOLDERS"])).toEqual({ result: "clear", entries: [] });
    }
    expect(compare("...", SYNTHETIC_LIST).result).toBe("grey_band");
  });
});

/** Files shaped like the Treasury's: no header, "-0- " for nothing, an old end-of-file mark. */
const sdnFile = (rows: [number, string, string][]) => `${rows.map(([n, name, type]) => `${n},"${name}",${type === "" ? "-0- " : `"${type}"`},"SYNTH",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Says ""nothing"", really."\r\n`).join("")}\u001a`;
const altFile = (rows: [number, string][]) => `${rows.map(([n, name], i) => `${n},${i + 1},"aka","${name}",-0- \r\n`).join("")}\u001a`;
const SDN = sdnFile([[11, "SYNTHETIC SDN ENTRY 0001", ""], [12, "EXAMPLE, Placeholder Q.", "individual"], [13, "SUPPLIER B IT EQUIPMENT", "vessel"]]);
const ALT = altFile([[11, "SUPPLIER A OFFICE FURNITURE"], [13, "SUPPLIER B IT EQUIPMENT"]]);
const A = "Supplier A Office Furniture (synthetic)";
const B = "Supplier B IT Equipment (synthetic)";

/** Where the Treasury sends its readers on to, as it does. */
const STORAGE = "https://synthetic-storage.s3.amazonaws.com/";

/** The timer, the Treasury and a database with the registered suppliers. */
function treasury() {
  const clock = { now: T0 };
  const db = migratedDb();
  const asked: string[] = [];
  const site: { files: [string, string]; version: number; answer?: () => Response } = { files: [SDN, ALT], version: 1 };
  const t = Object.assign(site, {
    clock,
    db,
    asked,
    sanctions: new Sanctions({
      db,
      now: () => clock.now,
      part_bytes: 40_000,
      least: { entries: 3, other_names: 2 },
      fetch: async (url, init) => {
        const at = FILES.indexOf(url.replace(STORAGE, "") as (typeof FILES)[number]);
        const range = (init.headers as Record<string, string>).range!;
        // The real one refuses a request without a name for its sender.
        if (!(init.headers as Record<string, string>)["user-agent"]) return new Response("no", { status: 403 });
        asked.push(range);
        if (site.answer) return site.answer();
        if (!url.startsWith(STORAGE)) return (asked.pop(), new Response(null, { status: 302, headers: { location: STORAGE + url } }));
        const file = site.files[at]!;
        const [first, last] = /(\d+)-(\d+)/.exec(range)!.slice(1).map(Number) as [number, number];
        if (first >= file.length) return new Response(null, { status: 416 });
        const part = file.slice(first, last + 1);
        return new Response(part, { status: 206, headers: { etag: `"${file.length}-${site.version}"`, "content-range": `bytes ${first}-${first + part.length - 1}/${file.length}`, "last-modified": "Tue, 12 Jan 2027 15:00:00 GMT" } });
      }
    }),
    /** One tick a minute until something other than a part was read. */
    async run(): Promise<string> {
      for (let i = 0; i < 2000; i++) {
        const result = await this.sanctions.readPart();
        if (result !== "read") return result;
        clock.now += MINUTE;
      }
      throw new Error("the read never ended");
    }
  });
  return t;
}
type Treasury = ReturnType<typeof treasury>;
const row = (t: Treasury) => t.db.prepare("SELECT * FROM sanctions_read").first<{ progress_json: string | null; next_at: string; failures: number }>();

describe("reading the list", () => {
  it("reads both files, leaves out vessels, and stores no name that is on the list", async () => {
    const t = treasury();
    expect(await t.sanctions.screen(A)).toEqual({ result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } });
    expect(await t.sanctions.readPart()).toBe("read");
    // Half a list is no list.
    expect((await t.sanctions.screen(B)).result).toBe("unavailable");
    expect(await t.run()).toBe("finished");
    expect(await t.sanctions.screen(A)).toMatchObject({ result: "match", list: { status: "current", list_date: "2027-01-12", checked_at: "2027-01-13T17:00:00Z", entries: [11] } });
    expect(await t.sanctions.screen(B)).toMatchObject({ result: "clear", list: { status: "current" } });
    // A name it was never compared with is not clear.
    expect((await t.sanctions.screen("Unregistered Synthetic Shop")).result).toBe("unavailable");
    expect(JSON.stringify(await Promise.all(["sanctions_list", "sanctions_results", "sanctions_read"].map((x) => t.db.prepare(`SELECT * FROM ${x}`).all())))).not.toMatch(/PLACEHOLDER|SDN ENTRY/i);
  });

  it("gives the same answer whatever the parts, and misses no line where two of them meet", async () => {
    const rows = Array.from({ length: 3000 }, (_, i): [number, string, string] => [i + 1, `SYNTHETIC ENTRY ${i + 1}`, ""]);
    rows[1499] = [1500, "SUPPLIER C GENERAL SUPPLIES", ""];
    const t = treasury();
    t.files = [sdnFile(rows), ALT];
    expect(await t.run()).toBe("finished");
    expect(t.asked.length).toBeGreaterThan(8);
    expect(await t.db.prepare("SELECT entries, other_names FROM sanctions_list").first()).toEqual({ entries: 3000, other_names: 2 });
    expect(await t.sanctions.screen("Supplier C General Supplies (synthetic)")).toMatchObject({ result: "match", list: { entries: [1500] } });
  });

  it("asks once a day, and when nothing changed writes only the time of the check", async () => {
    const t = treasury();
    await t.run();
    const digest = (await t.sanctions.screen(B)).list.digest;
    t.asked.length = 0;
    t.clock.now = T0 + 20 * HOUR - MINUTE;
    expect(await t.sanctions.readPart()).toBe("idle");
    expect(t.asked).toEqual([]);
    t.clock.now = T0 + 20 * HOUR;
    expect(await t.sanctions.readPart()).toBe("unchanged");
    expect(t.asked).toEqual(["bytes=0-0", "bytes=0-0"]);
    expect((await t.sanctions.screen(B)).list).toMatchObject({ checked_at: "2027-01-14T13:00:00Z", digest });
    expect(await t.sanctions.readPart()).toBe("idle");
  });

  it("reads it again when a file changed or a supplier was added, and uses the old list until then", async () => {
    const t = treasury();
    await t.run();
    t.files[1] = altFile([[11, "SOMETHING SYNTHETIC"], [12, "SUPPLIER B IT EQUIPMENT"]]);
    t.version = 2;
    t.clock.now = T0 + 24 * HOUR;
    expect(await t.sanctions.readPart()).toBe("read");
    expect((await t.sanctions.screen(A)).result).toBe("match");
    expect((await t.sanctions.screen(B)).result).toBe("clear");
    expect(await t.run()).toBe("finished");
    expect((await t.sanctions.screen(A)).result).toBe("clear");
    expect(await t.sanctions.screen(B)).toMatchObject({ result: "match", list: { entries: [12] } });
    await t.db.prepare("DELETE FROM sanctions_results WHERE name = ?").bind(A).run();
    t.clock.now += 24 * HOUR;
    expect(await t.sanctions.readPart()).toBe("read");
  });

  it("compares every name again at once when the rules changed, also halfway through a read", async () => {
    const t = treasury();
    await t.run();
    await t.db.prepare("UPDATE sanctions_list SET source = replace(source, ?, '[1,')").bind(`[${MATCHER_VERSION},`).run();
    expect(await t.sanctions.readPart()).toBe("read");
    // By now it has read part of the first file. Then the rules change again.
    await t.sanctions.readPart();
    await t.db.prepare("UPDATE sanctions_read SET progress_json = json_set(progress_json, '$.matcher', 1)").run();
    t.asked.length = 0;
    expect(await t.sanctions.readPart()).toBe("read");
    expect(t.asked).toEqual(["bytes=0-0", "bytes=0-0"]);
    expect(await t.run()).toBe("finished");
    expect(await t.sanctions.readPart()).toBe("idle");
    expect((await t.sanctions.screen(A)).result).toBe("match");
  });

  it("tells anyone how old the list is and how far a new one has come, and no name", async () => {
    const t = treasury();
    expect(await t.sanctions.status()).toEqual({ source: "OFAC_SDN", status: "missing", failures: 0 });
    await t.sanctions.readPart();
    expect(await t.sanctions.status()).toEqual({ source: "OFAC_SDN", status: "missing", failures: 0, reading: { started_at: "2027-01-13T17:00:00Z", entries: 0, other_names: 0, part_bytes: 40_000 } });
    await t.run();
    t.clock.now = T0 + 25 * HOUR;
    expect(await t.sanctions.status()).toEqual({ source: "OFAC_SDN", status: "current", checked_at: "2027-01-13T17:00:00Z", age_minutes: 1500, list_date: "2027-01-12", entries: 3, other_names: 2, failures: 0 });
    t.clock.now = T0 + 48 * HOUR;
    expect((await t.sanctions.status()).status).toBe("too_old");
  });

  it("lets only one of two calls at the same moment go on", async () => {
    const t = treasury();
    expect((await Promise.all([t.sanctions.readPart(), t.sanctions.readPart()])).sort()).toEqual(["idle", "read"]);
  });

  it.each<[string, (t: Treasury) => void, boolean]>([
    ["an error", (t) => (t.answer = () => new Response("no", { status: 503 })), true],
    ["a whole file instead of a part", (t) => (t.answer = () => new Response(SDN)), true],
    ["being sent somewhere else", (t) => (t.answer = () => new Response(null, { status: 302, headers: { location: "https://example.com/SDN.CSV" } })), true],
    ["no answer", (t) => (t.answer = () => { throw new Error("network"); }), true],
    ["a web page", (t) => (t.files[1] = "<!doctype html>\n<title>Down for maintenance</title>\n"), false],
    ["a file cut off inside a line", (t) => (t.files[1] = ALT.slice(0, -5)), false],
    ["a file cut off between two lines", (t) => (t.files[1] = `${ALT.slice(0, ALT.indexOf("\n") + 1)}`), false],
    ["far fewer names", (t) => (t.files[1] = altFile([[11, "A"]])), false],
    ["a file that changes halfway", (t) => (t.version = 3), false]
  ])("keeps the old list on %s, and waits longer after each failure", async (_, breakIt, keeps) => {
    const t = treasury();
    await t.run();
    t.version = 2;
    t.clock.now = T0 + 24 * HOUR;
    expect(await t.sanctions.readPart()).toBe("read");
    breakIt(t);
    expect(await t.run()).toBe("failed");
    expect((await row(t))!.progress_json !== null).toBe(keeps);
    expect((await t.sanctions.screen(A)).result).toBe("match");
    expect((await t.sanctions.screen(B)).result).toBe("clear");
    expect(await t.sanctions.readPart()).toBe("idle");
    t.clock.now += 5 * MINUTE;
    expect(await t.sanctions.readPart()).not.toBe("idle");
  });

  it("asks a Treasury that never answers at most 20 times a day", async () => {
    const t = treasury();
    t.answer = () => new Response("no", { status: 503 });
    for (let i = 0; i < 1440; i++) {
      await t.sanctions.readPart();
      t.clock.now += MINUTE;
    }
    expect(t.asked.length).toBeGreaterThan(5);
    expect(t.asked.length).toBeLessThan(20);
    expect((await t.sanctions.status()).last_error).toBe("the Treasury answered 503");
  });

  it("finishes a changed list although every tenth request fails, and forgets those failures", async () => {
    const t = treasury();
    t.files[0] = sdnFile(Array.from({ length: 12_000 }, (_, i) => [i + 1, `SYNTHETIC ENTRY ${i + 1}`, ""]));
    let ticks = 0;
    for (let result = ""; result !== "finished"; ticks++) {
      if (ticks > 200) throw new Error("the read never ended");
      if (t.asked.length % 10 === 9) t.answer = () => new Response("no", { status: 503 });
      else delete t.answer;
      result = await t.sanctions.readPart();
      t.clock.now += MINUTE;
    }
    // Every part was asked for in full: an error is no reason for smaller ones.
    expect(t.asked.filter((r) => r !== "bytes=0-0").every((r) => { const [a, b] = r.slice(6).split("-").map(Number) as [number, number]; return b - a === 39_999; })).toBe(true);
    expect((await row(t))!.failures).toBe(0);
  });

  it.each([
    ["at the start", "<!doctype html>\n"],
    ["at the end", SDN.slice(0, -1)]
  ])("starts over at most 20 times a day on a file that is wrong %s", async (_, file) => {
    const t = treasury();
    t.files[0] = file;
    let failed = 0;
    for (let i = 0; i < 1440; i++) {
      if ((await t.sanctions.readPart()) === "failed") failed++;
      t.clock.now += MINUTE;
    }
    expect(failed).toBeGreaterThan(5);
    expect(failed).toBeLessThan(20);
  });

  it("goes on with smaller parts after a call that was cut short", async () => {
    const t = treasury();
    t.files[0] = sdnFile(Array.from({ length: 3000 }, (_, i) => [i + 1, `SYNTHETIC ENTRY ${i + 1}`, ""]));
    await t.sanctions.readPart();
    t.clock.now += MINUTE;
    expect(await t.sanctions.readPart()).toBe("read");
    const { progress_json } = (await row(t))!;
    // What such a call leaves behind: its claim, and nothing else.
    await t.db.prepare("UPDATE sanctions_read SET failures = 1, next_at = '2027-01-13T17:06:00Z'").run();
    expect(await t.sanctions.readPart()).toBe("idle");
    t.clock.now += 5 * MINUTE;
    expect(await t.sanctions.readPart()).toBe("read");
    const { offset } = JSON.parse(progress_json!) as { offset: number };
    expect(t.asked.at(-1)).toBe(`bytes=${offset}-${offset + 20_000 - 1}`);
    expect(await t.run()).toBe("finished");
    expect((await row(t))!.failures).toBe(0);
  });

  it("clears nobody once the list is too old, and still says who was on it", async () => {
    const t = treasury();
    await t.run();
    t.clock.now = T0 + 47 * HOUR;
    expect((await t.sanctions.screen(B)).result).toBe("clear");
    t.clock.now += MINUTE;
    expect(await t.sanctions.screen(B)).toMatchObject({ result: "unavailable", list: { status: "too_old", checked_at: "2027-01-13T17:00:00Z" } });
    expect(await t.sanctions.screen(A)).toMatchObject({ result: "match", list: { status: "too_old" } });
  });
});

const OWNER = { ...MANAGER, actor_id: "usr_owner_june" as const, role: "owner" as const };
const C = "Supplier C General Supplies";
const CLOSE = ["SUPLIER A OFFICE FURNITURES", "SUPLIER B IT EQUIPMENTS", "SUPLIER C GENERAL SUPPLY"];

/** One stapler from every supplier; Supplier C is the cheapest. */
async function buy(options: HarnessOptions) {
  const h = harness(options);
  const made = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
  const round = requestId();
  await h.call("POST", `/api/requisitions/${made.json!.requisition_id as string}/quote-requests`, { key: round, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
  await h.settle();
  const status = (await h.call("GET", `/api/requests/${round}/status`)).json!;
  const summary = (await h.call("GET", `/api/requests/${round}/purchase`)).json!;
  return { h, round, status, summary, quotes: summary.quotes as { supplier: { merchant_id: string }; status: string; reason_codes: string[] }[] };
}

describe("a purchase and the sanctions list", () => {
  it.each([[A, 900_001], [B, 900_002], [C, 900_003]])("%s is close to its own misspelled entry and no other", (name, entry) => {
    expect(compare(name, CLOSE)).toEqual({ result: "grey_band", entries: [entry] });
  });

  it("goes on as before when no supplier is on it, and says which list that was", async () => {
    const { status, summary } = await buy({});
    expect(status).toMatchObject({ outcome: "APPROVE_WITHIN_LIMIT", reason_codes: expect.arrayContaining(["OFAC_CLEAR"]) });
    expect(summary.sanctions_list).toMatchObject({ status: "current", list_date: "2027-01-12", checked_at: "2027-01-13T17:00:00Z" });
  });

  it("never uses the quote of a supplier that is on it", async () => {
    const plain = await buy({});
    const winner = plain.quotes.find((q) => q.status === "chosen")!.supplier as { merchant_id: string; name?: string };
    const { status, quotes } = await buy({ sanctioned: [...SYNTHETIC_LIST, winner.name!.replace(" (synthetic)", "").toUpperCase()] });
    const theirs = quotes.find((q) => q.supplier.merchant_id === winner.merchant_id)!;
    expect(theirs).toMatchObject({ status: "excluded", reason_codes: expect.arrayContaining(["OFAC_MATCH"]) });
    expect(quotes.find((q) => q.status === "chosen")?.supplier.merchant_id).not.toBe(winner.merchant_id);
    expect(status.reason_codes).not.toContain("OFAC_MATCH");
  });

  it("stops when every supplier is on it", async () => {
    const { status } = await buy({ sanctioned: ["SUPPLIER A OFFICE FURNITURE", "SUPPLIER B IT EQUIPMENT", C] });
    expect(status).toMatchObject({ state: "blocked", outcome: "BLOCK" });
  });

  it.each([
    ["a close name", CLOSE, "OFAC_GREY_BAND", "current"],
    ["no list", null, "OFAC_LIST_UNAVAILABLE", "missing"]
  ])("waits for the owner, however small it is, with %s", async (_, sanctioned, code, list) => {
    const { h, status, summary } = await buy({ sanctioned });
    expect(status).toMatchObject({ state: "pending_approval", outcome: "ESCALATE_REVIEW", reason_codes: expect.arrayContaining([code]) });
    expect(status.reason_codes).not.toContain("OFAC_CLEAR");
    expect(summary.sanctions_list).toMatchObject({ status: list });
    expect((await h.call("GET", "/api/approvals", { persona: MANAGER })).json!.items).toEqual([]);
    const [card] = (await h.call("GET", "/api/approvals", { persona: OWNER })).json!.items as { card_id: string; gate: { decision_digest: string } }[];
    const body = { decision: "approve", decision_digest: card!.gate.decision_digest };
    expect((await h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: MANAGER, key: requestId(), body })).status).toBe(403);
    expect((await h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: OWNER, key: requestId(), body })).status).toBe(201);
  });

  it("is checked again at the approval: a supplier listed since then can't be approved", async () => {
    const { h, status } = await buy({ sanctioned: CLOSE });
    expect(status.state).toBe("pending_approval");
    await loadList(h.d1, h.clock.now, ["SUPPLIER A OFFICE FURNITURE", "SUPPLIER B IT EQUIPMENT", C]);
    const [card] = (await h.call("GET", "/api/approvals", { persona: OWNER })).json!.items as { card_id: string; gate: { decision_digest: string } }[];
    const refused = await h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: OWNER, key: requestId(), body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
    expect(refused.status).toBe(409);
    expect(refused.json!.reason_code).toBe("OFAC_MATCH");
  });

  it("a close name to another entry than the owner was shown needs another look", async () => {
    const { h } = await buy({ sanctioned: CLOSE });
    await h.d1.prepare("UPDATE sanctions_results SET entries_json = '[900077]'").run();
    const [card] = (await h.call("GET", "/api/approvals", { persona: OWNER })).json!.items as { card_id: string; gate: { decision_digest: string } }[];
    const refused = await h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: OWNER, key: requestId(), body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
    expect(refused).toMatchObject({ status: 409, json: { reason_code: "OFAC_GREY_BAND", detail: expect.stringContaining("another entry") } });
  });

  it("says so when the list has become too old to approve a supplier it cleared", async () => {
    const h = harness({ sanctioned: null });
    await loadList(h.d1, h.clock.now);
    const made = await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS });
    await h.call("POST", `/api/requisitions/${made.json!.requisition_id as string}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    await h.d1.prepare("UPDATE sanctions_list SET checked_at = '2027-01-01T00:00:00Z'").run();
    const [card] = (await h.call("GET", "/api/approvals", { persona: MANAGER })).json!.items as { card_id: string; gate: { decision_digest: string } }[];
    const decide = () => h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: MANAGER, key: requestId(), body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
    const refused = await decide();
    expect(refused.json).toMatchObject({ reason_code: "OFAC_LIST_UNAVAILABLE", detail: expect.stringContaining("up-to-date sanctions list") });
    await loadList(h.d1, h.clock.now);
    expect((await decide()).status).toBe(201);
    const receipt = await h.d1.prepare("SELECT receipt_json FROM receipts WHERE event = 'approval_decided'").first<{ receipt_json: string }>();
    expect(JSON.parse(receipt!.receipt_json)).toMatchObject({ sanctions_list: { status: "current" }, checks: expect.arrayContaining([{ check: "vendor.sanctions_list", result: "pass", reason_code: "OFAC_CLEAR" }]) });
  });
});
