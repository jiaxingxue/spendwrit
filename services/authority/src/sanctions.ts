/**
 * The sanctions check: every supplier's name against the US Treasury's list of Specially Designated
 * Nationals (OFAC's SDN list), read from the Treasury itself.
 *
 *   - Read again once it is a day old. A read counts only if both files arrive whole: a short,
 *     broken or refused answer changes nothing, and the list in use simply gets older.
 *   - No list, or none read in full for two days: the answer is "unavailable" and a person decides.
 *     It is never taken as clear.
 *   - Vessels and aircraft are left out: a supplier is a company or a person.
 *   - Receipts and pages name an entry by the Treasury's number for it, never by a name on the list.
 */
import type { OfacResult, SanctionsList } from "@spendwrit/contracts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import { sha256b64uOf } from "./quotes.js";
import { compareName, MATCHER_VERSION, normalizeName, type ListedName, type NameResult } from "./sanctions-match.js";

const SOURCE = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
/** The entries, and their other names. Neither file has a header line. */
export const SDN_URL = `${SOURCE}/SDN.CSV`;
export const ALT_URL = `${SOURCE}/ALT.CSV`;

const HOUR = 3_600_000;
export const REFRESH_AFTER_MS = 24 * HOUR;
export const TOO_OLD_MS = 48 * HOUR;
/** After a read that failed, or while one runs, wait this long before the next. */
const RETRY_AFTER_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
/** The real files hold far more. Fewer means that something else, or only a part, was sent. */
const LEAST_ENTRIES = 10_000;
const LEAST_OTHER_NAMES = 5_000;
/** D1 allows 2 MB in a row; a letter can take three bytes. */
const PART_LENGTH = 500_000;

export interface Screening {
  result: OfacResult;
  /** For the receipt: which list, how old, and which entries. */
  list: SanctionsList;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The rows of a CSV file. Quoted fields may hold commas, line ends and doubled quotes. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let at = 0;
  // The Treasury's files end with the old end-of-file mark.
  const end = text.endsWith("\u001a") ? text.length - 1 : text.length;
  while (at < end) {
    let field: string;
    if (text[at] === '"') {
      let close = at + 1;
      for (;;) {
        close = text.indexOf('"', close);
        if (close === -1 || close >= end) throw new Error("the file ends inside a quoted field");
        if (text[close + 1] !== '"') break;
        close += 2;
      }
      field = text.slice(at + 1, close).replaceAll('""', '"');
      at = close + 1;
      while (at < end && text[at] === " ") at++;
      if (at < end && text[at] !== "," && text[at] !== "\r" && text[at] !== "\n") throw new Error("text follows a quoted field");
    } else {
      const start = at;
      while (at < end && text[at] !== "," && text[at] !== "\n") at++;
      field = text.slice(start, at).trim();
    }
    row.push(field);
    if (text[at] === "\r") at++;
    if (at >= end) throw new Error("the file ends inside a line");
    if (text[at] === "\n") {
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    }
    at++;
  }
  if (row.length > 0) throw new Error("the file ends inside a line");
  return rows;
}

const NUMBER = /^[1-9][0-9]{0,8}$/;
const NOT_A_SUPPLIER = new Set(["vessel", "aircraft"]);

/** The names in the Treasury's two files. Throws if either isn't what it should be. */
export function readFiles(sdn: string, alt: string, least = { entries: LEAST_ENTRIES, other: LEAST_OTHER_NAMES }): ListedName[] {
  const names: ListedName[] = [];
  const all = new Set<number>();
  const kept = new Set<number>();
  for (const [id, name, type] of csvRows(sdn)) {
    if (!NUMBER.test(id ?? "") || !name || name === "-0-" || type === undefined) throw new Error("an entry has no number, name or type");
    all.add(Number(id));
    if (NOT_A_SUPPLIER.has(type.trim().toLowerCase())) continue;
    kept.add(Number(id));
    names.push({ entry: Number(id), name });
  }
  let other = 0;
  for (const [id, , , name] of csvRows(alt)) {
    if (!NUMBER.test(id ?? "") || !name || name === "-0-" || !all.has(Number(id))) throw new Error("another name has no number or name, or belongs to no entry");
    other++;
    if (kept.has(Number(id))) names.push({ entry: Number(id), name });
  }
  if (all.size < least.entries || other < least.other) throw new Error(`only ${all.size} entries and ${other} other names`);
  return names;
}

/**
 * The statements that put a list into use, in one batch: its names, and the time it was read. Tests
 * and the evaluation load their synthetic lists with this too.
 */
export async function listStatements(db: D1DatabaseLike, names: readonly ListedName[], list_date: string | null, now_ms: number): Promise<D1PreparedStatementLike[]> {
  const lines = [...new Set(names.map((n) => [n.entry, normalizeName(n.name)] as const).filter(([, name]) => name !== "").map(([entry, name]) => `${entry} ${name}`))].sort();
  if (lines.length === 0) throw new Error("the list holds no names");
  const body = lines.join("\n");
  const digest = await sha256b64uOf(body);
  const at = iso(now_ms);
  const parts: string[] = [];
  for (let i = 0; i < body.length; i += PART_LENGTH) parts.push(body.slice(i, i + PART_LENGTH));
  return [
    db.prepare("INSERT INTO sanctions_lists (digest, list_date, names, loaded_at) VALUES (?, ?, ?, ?) ON CONFLICT (digest) DO UPDATE SET list_date = excluded.list_date").bind(digest, list_date, lines.length, at),
    ...parts.map((part, i) => db.prepare("INSERT INTO sanctions_parts (digest, part, body) VALUES (?, ?, ?) ON CONFLICT (digest, part) DO NOTHING").bind(digest, i, part)),
    db.prepare("UPDATE sanctions_state SET digest = ?, checked_at = ? WHERE id = 1").bind(digest, at),
    db.prepare("DELETE FROM sanctions_parts WHERE digest != ?").bind(digest),
    db.prepare("DELETE FROM sanctions_results WHERE digest != ?").bind(digest)
  ];
}

interface Current {
  digest: string | null;
  checked_at: string | null;
  list_date: string | null;
}

export interface SanctionsDeps {
  db: D1DatabaseLike;
  now: () => number;
  /** Null: never read the Treasury (a local run). The list then has to be loaded by hand. */
  fetch: ((url: string, init: RequestInit) => Promise<Response>) | null;
  least?: { entries: number; other: number };
}

/** The names of the list in use, kept while this Worker stays warm. */
let warm: { digest: string; names: { entry: number; normalized: string }[] } | undefined;

export class Sanctions {
  constructor(private readonly deps: SanctionsDeps) {}

  #current(): Promise<Current | null> {
    return this.deps.db.prepare("SELECT s.digest, s.checked_at, l.list_date FROM sanctions_state s LEFT JOIN sanctions_lists l ON l.digest = s.digest WHERE s.id = 1").first<Current>();
  }

  /** Read the Treasury's list if ours is a day old. Never throws: a failure leaves the list as it was. */
  async refreshIfDue(): Promise<void> {
    const now = this.deps.now();
    try {
      if (!this.deps.fetch) return;
      // One caller at a time: only the one whose UPDATE changes the row goes on.
      const claim = await this.deps.db
        .prepare("UPDATE sanctions_state SET tried_at = ? WHERE id = 1 AND (checked_at IS NULL OR checked_at <= ?) AND (tried_at IS NULL OR tried_at <= ?)")
        .bind(iso(now), iso(now - REFRESH_AFTER_MS), iso(now - RETRY_AFTER_MS))
        .run();
      if ((claim.meta.changes ?? 0) === 0) return;
      const [sdn, alt] = await Promise.all([this.#get(SDN_URL), this.#get(ALT_URL)]);
      const names = readFiles(sdn.text, alt.text, this.deps.least);
      // The newer of the two dates: either file can change alone.
      const dates = [sdn.date, alt.date].filter((d) => d !== null).sort();
      await this.deps.db.batch(await listStatements(this.deps.db, names, dates.at(-1) ?? null, now));
    } catch (error) {
      console.error("authority: the sanctions list was not refreshed:", (error as Error).message);
    }
  }

  async #get(url: string): Promise<{ text: string; date: string | null }> {
    const response = await this.deps.fetch!(url, { headers: { accept: "text/csv" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const changed = Date.parse(response.headers.get("last-modified") ?? "");
    return { text: await response.text(), date: Number.isNaN(changed) ? null : iso(changed).slice(0, 10) };
  }

  /** What the list says about one name, now. */
  async screen(name: string): Promise<Screening> {
    const current = await this.#current();
    if (!current?.digest || !current.checked_at) return { result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } };
    const age = this.deps.now() - Date.parse(current.checked_at);
    const list: SanctionsList = { source: "OFAC_SDN", status: age <= TOO_OLD_MS ? "current" : "too_old", checked_at: current.checked_at, digest: current.digest, ...(current.list_date ? { list_date: current.list_date } : {}) };
    const found = await this.#compare(current.digest, name);
    // Replaced or damaged while it was read: as good as no list.
    if (!found) return { result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } };
    // An old list can still tell that a name is on it. It can't tell that a name isn't.
    const result = found.result === "clear" && list.status !== "current" ? "unavailable" : found.result;
    return { result, list: { ...list, ...(found.entries.length > 0 ? { entries: found.entries } : {}) } };
  }

  async #compare(digest: string, name: string): Promise<NameResult | null> {
    const stored = await this.deps.db.prepare("SELECT result, entries_json FROM sanctions_results WHERE digest = ? AND matcher = ? AND name = ?").bind(digest, MATCHER_VERSION, name).first<{ result: NameResult["result"]; entries_json: string }>();
    if (stored) return { result: stored.result, entries: JSON.parse(stored.entries_json) as number[] };
    if (warm?.digest !== digest) {
      const { results } = await this.deps.db.prepare("SELECT body FROM sanctions_parts WHERE digest = ? ORDER BY part").bind(digest).all<{ body: string }>();
      const body = results.map((r) => r.body).join("");
      if ((await sha256b64uOf(body)) !== digest) return null;
      warm = { digest, names: body.split("\n").map((line) => { const at = line.indexOf(" "); return { entry: Number(line.slice(0, at)), normalized: line.slice(at + 1) }; }) };
    }
    const found = compareName(name, warm.names);
    await this.deps.db.prepare("INSERT INTO sanctions_results (digest, matcher, name, result, entries_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(digest, MATCHER_VERSION, name, found.result, JSON.stringify(found.entries)).run();
    return found;
  }
}
