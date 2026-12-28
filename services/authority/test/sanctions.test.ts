/** The sanctions check: the matcher, reading the Treasury's files, and what each result does to a purchase. Every listed name is invented. */
import { describe, expect, it } from "vitest";
import { compareName, normalizeName } from "../src/sanctions-match.js";
import { ALT_URL, csvRows, readFiles, Sanctions, SDN_URL } from "../src/sanctions.js";
import { harness, MANAGER, requestId, STAPLER, T0, type HarnessOptions } from "./harness.js";
import { listed, loadList, SYNTHETIC_LIST } from "./sanctions-support.js";
import { migratedDb } from "./sqlite-d1.js";

const HOUR = 3_600_000;
const compare = (name: string, list: string[]) => compareName(name, listed(list).map(({ entry, name }) => ({ entry, normalized: normalizeName(name) })));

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
    ["one telling word", "Zzyzxco Trading", "ZZYZXCO"]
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
const sdnFile = (rows: [number, string, string][]) => `${rows.map(([n, name, type]) => `${n},"${name}",${type === "" ? "-0- " : `"${type}"`},"SYNTH",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Says ""nothing"", really."`).join("\r\n")}\r\n\u001a`;
const altFile = (rows: [number, string][]) => `${rows.map(([n, name], i) => `${n},${i + 1},"aka","${name}",-0- `).join("\r\n")}\r\n\u001a`;
const SDN = sdnFile([[11, "SYNTHETIC SDN ENTRY 0001", ""], [12, "EXAMPLE, Placeholder Q.", "individual"], [13, "IMAGINARY BOAT", "vessel"]]);
const ALT = altFile([[11, "ZZYZX IMAGINARY HOLDINGS"], [13, "OTHER BOAT"]]);
const LEAST = { entries: 3, other: 2 };

describe("the Treasury's files", () => {
  it("gives every name of every company and person, and leaves out vessels", () => {
    expect(readFiles(SDN, ALT, LEAST)).toEqual([{ entry: 11, name: "SYNTHETIC SDN ENTRY 0001" }, { entry: 12, name: "EXAMPLE, Placeholder Q." }, { entry: 11, name: "ZZYZX IMAGINARY HOLDINGS" }]);
    expect(csvRows('1,"a ""b"", c",-0- \n')).toEqual([["1", 'a "b", c', "-0-"]]);
  });

  it.each([
    ["cut off inside a name", SDN.slice(0, 60), ALT],
    ["cut off inside a line", SDN.slice(0, -3), ALT],
    ["a web page", "<!doctype html>\n<title>Down for maintenance</title>\n", ALT],
    ["nothing", "", ALT],
    ["too few entries", sdnFile([[11, "SYNTHETIC SDN ENTRY 0001", ""]]), altFile([[11, "A"], [11, "B"]])],
    ["another name of no entry", SDN, altFile([[11, "A"], [99, "B"]])]
  ])("refuses %s", (_, sdn, alt) => {
    expect(() => readFiles(sdn, alt, LEAST)).toThrow();
  });

  it("refuses a file that is far smaller than the real one", () => {
    expect(() => readFiles(SDN, ALT)).toThrow(/only 3 entries/);
  });
});

function treasury(answer: (url: string) => Response = (url) => new Response(url === SDN_URL ? SDN : ALT, { headers: { "last-modified": "Tue, 12 Jan 2027 15:00:00 GMT" } })) {
  const clock = { now: T0 };
  const db = migratedDb();
  const asked: string[] = [];
  const state = { answer };
  const sanctions = new Sanctions({ db, now: () => clock.now, fetch: async (url) => (asked.push(url), state.answer(url)), least: LEAST });
  return { clock, db, asked, state, sanctions };
}

describe("reading the list every day", () => {
  it("reads both files once, whoever asks, and again only when a day has passed", async () => {
    const t = treasury();
    await Promise.all([t.sanctions.refreshIfDue(), t.sanctions.refreshIfDue()]);
    expect(t.asked.sort()).toEqual([ALT_URL, SDN_URL]);
    expect(await t.sanctions.screen("Zzyzx Imaginary Holdings")).toEqual({ result: "match", list: { source: "OFAC_SDN", status: "current", list_date: "2027-01-12", checked_at: "2027-01-13T17:00:00Z", digest: expect.stringMatching(/^[\w-]{43}$/), entries: [11] } });
    expect(await t.sanctions.screen("Imaginary Boat")).toMatchObject({ result: "clear" });
    t.clock.now += 23 * HOUR;
    await t.sanctions.refreshIfDue();
    expect(t.asked).toHaveLength(2);
    t.clock.now += HOUR;
    t.state.answer = (url) => new Response(url === SDN_URL ? sdnFile([[21, "NEW SYNTHETIC ENTRY", ""], [22, "X IMAGINARY", ""], [23, "Y IMAGINARY", ""]]) : altFile([[21, "A SYNTHETIC"], [22, "B SYNTHETIC"]]));
    await t.sanctions.refreshIfDue();
    expect(t.asked).toHaveLength(4);
    expect((await t.sanctions.screen("Zzyzx Imaginary Holdings")).result).toBe("clear");
    const now = await t.sanctions.screen("New Synthetic Entry");
    expect(now).toMatchObject({ result: "match", list: { checked_at: "2027-01-14T17:00:00Z", entries: [21] } });
    expect(now.list).not.toHaveProperty("list_date");
    expect(await t.db.prepare("SELECT COUNT(DISTINCT digest) AS n FROM sanctions_parts").first()).toEqual({ n: 1 });
  });

  it.each([
    ["an error", () => new Response("no", { status: 503 })],
    ["a cut-off file", () => new Response(SDN.slice(0, 60))],
    ["no answer", () => { throw new Error("network"); }]
  ])("keeps the old list on %s, tries again later, and stops clearing names once it is two days old", async (_, bad) => {
    const t = treasury();
    await t.sanctions.refreshIfDue();
    t.state.answer = bad;
    t.clock.now += 47 * HOUR;
    await t.sanctions.refreshIfDue();
    await t.sanctions.refreshIfDue();
    expect(t.asked).toHaveLength(4);
    expect((await t.sanctions.screen("Supplier A")).result).toBe("clear");
    t.clock.now += 2 * HOUR;
    expect(await t.sanctions.screen("Supplier A")).toMatchObject({ result: "unavailable", list: { status: "too_old", checked_at: "2027-01-13T17:00:00Z" } });
    // An old list still says who was on it.
    expect(await t.sanctions.screen("Zzyzx Imaginary Holdings")).toMatchObject({ result: "match", list: { status: "too_old" } });
    t.state.answer = (url) => new Response(url === SDN_URL ? SDN : ALT);
    await t.sanctions.refreshIfDue();
    expect((await t.sanctions.screen("Supplier A")).result).toBe("clear");
  });

  it("clears nobody with no list, or with a stored list that is damaged", async () => {
    const t = treasury();
    expect(await t.sanctions.screen("Supplier A")).toEqual({ result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } });
    await loadList(t.db, t.clock.now, ["DAMAGED SYNTHETIC LIST", "SECOND ENTRY"]);
    await t.db.prepare("UPDATE sanctions_parts SET body = 'x'").run();
    expect((await t.sanctions.screen("Supplier A")).result).toBe("unavailable");
  });
});

const OWNER = { ...MANAGER, actor_id: "usr_owner_june" as const, role: "owner" as const };
const C = "Supplier C General Supplies";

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
    ["a close name", ["SUPLIER A OFFICE FURNITURES", "SUPLIER B IT EQUIPMENTS", "SUPLIER C GENERAL SUPPLY"], "OFAC_GREY_BAND", "current"],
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
    const { h, status } = await buy({ sanctioned: ["SUPLIER A OFFICE FURNITURES", "SUPLIER B IT EQUIPMENTS", "SUPLIER C GENERAL SUPPLY"] });
    expect(status.state).toBe("pending_approval");
    await loadList(h.d1, h.clock.now, ["SUPPLIER A OFFICE FURNITURE", "SUPPLIER B IT EQUIPMENT", C]);
    const [card] = (await h.call("GET", "/api/approvals", { persona: OWNER })).json!.items as { card_id: string; gate: { decision_digest: string } }[];
    const refused = await h.call("POST", `/api/approvals/${card!.card_id}/decision`, { persona: OWNER, key: requestId(), body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
    expect(refused.status).toBe(409);
    expect(refused.json!.reason_code).toBe("OFAC_MATCH");
  });
});
