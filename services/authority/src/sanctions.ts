/**
 * The sanctions check: every supplier's name against the US Treasury's list of Specially Designated
 * Nationals (OFAC's SDN list), read from the Treasury itself.
 *
 *   - The list is 7 MB, and a Worker's computing time per call is limited. So a timer reads it part by
 *     part, one part a minute, and compares each part with the registered suppliers' names on the way:
 *     large parts on the live site, small ones on the previews' free plan (SANCTIONS_PART_BYTES). A
 *     purchase only looks the result up. Nothing here runs inside one.
 *   - Once a day the timer asks the Treasury whether its files changed. If they didn't, only the time
 *     of that check is written. If they did, it reads them, and the list in use stays until the new
 *     one was read to its end mark, unchanged from the first part to the last, and is not far smaller.
 *   - A failure waits longer each time, up to two hours. After a call that Cloudflare cut short, the
 *     parts are smaller for the rest of that read.
 *   - No list, or one too old, or a name it wasn't compared with: the answer is "unavailable" and a
 *     person decides. It is never taken as clear.
 *   - Vessels and aircraft are left out: a supplier is a company or a person.
 *   - Receipts and pages name an entry by the Treasury's number for it. No name on the list is stored.
 */
import type { OfacResult, ReasonCode, ReceiptCheck, SanctionsList, SanctionsListStatus } from "@spendwrit/contracts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.js";
import { base64url } from "./ids.js";
import { MATCHER_VERSION, NameCheck, normalizeName, type NameResult } from "./sanctions-match.js";

const SOURCE = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
/** The entries, then their other names. Neither file has a header line. */
export const FILES = [`${SOURCE}/SDN.CSV`, `${SOURCE}/ALT.CSV`] as const;
/** How much one call reads where SANCTIONS_PART_BYTES is not set: the free plan's size (measured: README.md). */
export const PART_BYTES = 49_152;
const LEAST_PART_BYTES = 16_384;

const HOUR = 3_600_000;
/** Early enough that a changed list, which takes over two hours to read in small parts, is in use before the old one is a day old. */
export const REFRESH_AFTER_MS = 20 * HOUR;
/** The Verifier allows 48 hours at the time of the receipt, which is written a little later than this is asked. */
export const TOO_OLD_MS = 47 * HOUR;
/** A read that isn't done by then starts over. */
const READ_WITHIN_MS = 20 * HOUR;
/** After a failure: 5 minutes, 10, 20 and so on, up to two hours. Longer than a part can take. */
const waitMs = (failures: number) => Math.min(5 * 60_000 * 2 ** Math.min(failures, 10), 2 * HOUR);
/** The Treasury answers 403 to a request without one, and a Worker sends none by itself. */
const USER_AGENT = "sanctions-list-reader/1.0";
const FETCH_TIMEOUT_MS = 20_000;
/** The real files hold about 19,600 and 20,200. Far fewer means that something else was sent. */
const LEAST = { entries: 10_000, other_names: 5_000 };
/** A list that lost more than this share since the last one is not believed either. */
const MOST_LOST = 0.1;

export interface Screening {
  result: OfacResult;
  /** For the receipt: which list, how old, and which entries. */
  list: SanctionsList;
}

export const OFAC_CODE = { match: "OFAC_MATCH", grey_band: "OFAC_GREY_BAND", unavailable: "OFAC_LIST_UNAVAILABLE", clear: "OFAC_CLEAR" } as const satisfies Record<OfacResult, ReasonCode>;

/** How a receipt records the check. */
export function sanctionsCheck(result: OfacResult): ReceiptCheck {
  return { check: "vendor.sanctions_list", result: result === "clear" ? "pass" : result === "unavailable" ? "skipped" : "fail", reason_code: OFAC_CODE[result] };
}

/** Entries behind a near match now that the person who decided was not shown: those not on the receipt of the award, or of the approval. */
export async function unseenEntries(db: D1DatabaseLike, now: Screening, shown: { award_of: string } | { receipt_id: string }): Promise<boolean> {
  if (now.result !== "grey_band") return false;
  const [where, id] = "receipt_id" in shown ? ["receipt_id = ?", shown.receipt_id] : ["request_id = ? AND event = 'award_made'", shown.award_of];
  const row = await db.prepare(`SELECT json_extract(receipt_json, '$.sanctions_list.entries') AS entries FROM receipts WHERE ${where}`).bind(id).first<{ entries: string | null }>();
  const seen = JSON.parse(row?.entries ?? "[]") as number[];
  return (now.list.entries ?? []).some((entry) => !seen.includes(entry));
}

/** A read in progress, between two parts. */
interface Progress {
  started_at: string;
  /** The rules its names were compared by. Other rules start over. */
  matcher: number;
  file: 0 | 1;
  /** Where the next part of `file` starts: always the start of a line. */
  offset: number;
  /** Both files as first seen. Another one means that the Treasury published meanwhile. */
  etags: readonly [string, string];
  list_date: string | null;
  entries: number;
  other_names: number;
  /** SHA-256 over the previous value and the part's bytes. */
  digest: string;
  /** How much to ask for. */
  part_bytes: number;
  /** The row's `failures` when this read began: reads that had to start over. A good part sets it back to that. */
  failed_reads: number;
  /** Failures since the last good part that were an error, and not a call cut short. */
  errors: number;
  /** Entry numbers of vessels and aircraft, whose other names don't count either. */
  left_out: number[];
  names: { name: string; same: number[]; near: number[] }[];
}

/** Can a list checked this long ago still clear a name? */
const usable = (age_ms: number) => age_ms >= 0 && age_ms <= TOO_OLD_MS;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Which files, compared by which rules. */
const sourceOf = (etags: readonly string[]) => JSON.stringify([MATCHER_VERSION, ...etags]);

/** The answer can't be used, now or by asking for the same part again. */
class Unusable extends Error {}

const NAME = '"((?:[^"\\r\\n]|"")*)"';
/** One whole line of each file: the entry's number, its name and its type; the entry's number and another name. */
const LINE = [new RegExp(`([1-9][0-9]{0,8}),${NAME},(-0- |"[^"\\r\\n]*"),[^\\r\\n]*\\r\\n`, "y"), new RegExp(`([1-9][0-9]{0,8}),[0-9]+,(?:-0- |"[^"\\r\\n]*"),${NAME},[^\\r\\n]*\\r\\n`, "y")] as const;
const LEFT_OUT = new Set(['"vessel"', '"aircraft"']);

/** Compare the whole lines in `text` with every name, and count them. Anything that isn't such a line is refused. */
export function readLines(p: Progress, text: string): void {
  const checks = p.names.map(({ name, same, near }) => new NameCheck(name, { same, near }));
  const leftOut = new Set(p.left_out);
  const line = LINE[p.file];
  line.lastIndex = 0;
  let at = 0;
  while (at < text.length) {
    const found = line.exec(text);
    if (!found || found[2] === "") throw new Unusable("a line is not what the Treasury's file holds");
    at = line.lastIndex;
    const entry = Number(found[1]);
    if (p.file === 1) p.other_names++;
    else {
      p.entries++;
      if (LEFT_OUT.has(found[3]!)) {
        p.left_out.push(entry);
        continue;
      }
    }
    if (p.file === 1 && leftOut.has(entry)) continue;
    const normalized = normalizeName(found[2]!.replaceAll('""', '"'));
    for (const check of checks) check.compare(entry, normalized);
  }
}

interface ListRow {
  digest: string;
  source: string;
  list_date: string;
  checked_at: string;
  entries: number;
  other_names: number;
}

/** The statements that put a finished read into use, all at once. Results that stay the same are not written again. */
export function useList(db: D1DatabaseLike, list: ListRow, results: readonly ({ name: string } & NameResult)[]): D1PreparedStatementLike[] {
  return [
    db.prepare("INSERT INTO sanctions_list (id, digest, source, list_date, checked_at, entries, other_names) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET digest = excluded.digest, source = excluded.source, list_date = excluded.list_date, checked_at = excluded.checked_at, entries = excluded.entries, other_names = excluded.other_names").bind(list.digest, list.source, list.list_date, list.checked_at, list.entries, list.other_names),
    db.prepare("DELETE FROM sanctions_results WHERE name NOT IN (SELECT value FROM json_each(?))").bind(JSON.stringify(results.map((r) => r.name))),
    ...results.map((r) => db.prepare("INSERT INTO sanctions_results (name, result, entries_json) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET result = excluded.result, entries_json = excluded.entries_json WHERE result <> excluded.result OR entries_json <> excluded.entries_json").bind(r.name, r.result, JSON.stringify(r.entries)))
  ];
}

export interface SanctionsDeps {
  db: D1DatabaseLike;
  now: () => number;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  part_bytes?: number;
  least?: { entries: number; other_names: number };
}

export class Sanctions {
  constructor(private readonly deps: SanctionsDeps) {}

  /**
   * One tick of the timer: ask for one part, if a read is due or under way. Never throws. A failure
   * leaves the list in use as it was.
   */
  async readPart(): Promise<"idle" | "unchanged" | "read" | "finished" | "failed"> {
    const { db } = this.deps;
    const now = this.deps.now();
    try {
      const state = await db.prepare("SELECT r.progress_json, r.next_at, r.failures, l.* FROM sanctions_read r LEFT JOIN sanctions_list l ON l.id = 1 WHERE r.id = 1").first<{ progress_json: string | null; next_at: string; failures: number } & { [K in keyof ListRow]: ListRow[K] | null }>();
      if (!state || state.next_at > iso(now)) return "idle";
      const list = state.checked_at === null ? null : (state as ListRow);
      let p = state.progress_json === null ? null : (JSON.parse(state.progress_json) as Progress);
      if (p && (p.matcher !== MATCHER_VERSION || now - Date.parse(p.started_at) > READ_WITHIN_MS)) p = null;
      // New rules don't wait for the day to pass.
      const sameRules = list?.source.startsWith(sourceOf([]).slice(0, -1) + ",");
      if (!p && list && sameRules && now - Date.parse(list.checked_at) < REFRESH_AFTER_MS) return "idle";
      // One call at a time: only the one whose UPDATE changes the row goes on. It counts as a failure
      // until it is done, so that a call which is cut short waits like any other failure.
      const { failures } = state;
      const since = p ? failures - p.failed_reads : failures;
      const claimed = iso(now + waitMs(since));
      const claim = await db.prepare("UPDATE sanctions_read SET next_at = ?, failures = failures + 1 WHERE id = 1 AND next_at = ? AND failures = ? AND progress_json IS ?").bind(claimed, state.next_at, failures, state.progress_json).run();
      if ((claim.meta.changes ?? 0) === 0) return "idle";
      const done = (progress: Progress | null, left: number) => db.prepare("UPDATE sanctions_read SET progress_json = ?, next_at = '', failures = ?, last_error = NULL WHERE id = 1 AND next_at = ?").bind(progress && JSON.stringify(progress), left, claimed);
      try {
        if (!p) {
          const names = await this.#names();
          const etags = [await this.#etag(0), await this.#etag(1)] as const;
          if (list?.source === sourceOf(etags) && (await this.#compared(names))) {
            await db.batch([db.prepare("UPDATE sanctions_list SET checked_at = ? WHERE id = 1").bind(iso(now)), done(null, 0)]);
            return "unchanged";
          }
          p = { started_at: iso(now), matcher: MATCHER_VERSION, file: 0, offset: 0, etags, list_date: null, entries: 0, other_names: 0, digest: "", part_bytes: this.deps.part_bytes ?? PART_BYTES, failed_reads: failures, errors: 0, left_out: [], names: names.map((name) => ({ name, same: [], near: [] })) };
          await done(p, failures).run();
          return "read";
        }
        p.part_bytes = Math.max(LEAST_PART_BYTES, p.part_bytes >> Math.max(0, since - p.errors));
        p.errors = 0;
        if (!(await this.#next(p))) {
          await done(p, p.failed_reads).run();
          return "read";
        }
        const least = this.deps.least ?? LEAST;
        if (p.entries < Math.max(least.entries, (list?.entries ?? 0) * (1 - MOST_LOST)) || p.other_names < Math.max(least.other_names, (list?.other_names ?? 0) * (1 - MOST_LOST))) throw new Unusable(`only ${p.entries} entries and ${p.other_names} other names`);
        // The first file must still be the one that was read, or the two may not belong together.
        if ((await this.#etag(0)) !== p.etags[0]) throw new Unusable("the files changed while they were read");
        const results = p.names.map(({ name, same, near }) => ({ name, ...new NameCheck(name, { same, near }).result }));
        await db.batch([...useList(db, { digest: p.digest, source: sourceOf(p.etags), list_date: p.list_date!, checked_at: p.started_at, entries: p.entries, other_names: p.other_names }, results), done(null, 0)]);
        return "finished";
      } catch (error) {
        // What can't be used starts over. Anything else, such as no answer, is asked for again, from where the last good part ended.
        const before = state.progress_json === null || error instanceof Unusable ? null : (JSON.parse(state.progress_json) as Progress);
        // Starting over waits longer each time too, however many good parts came before.
        const next = before ? claimed : iso(now + waitMs(p?.failed_reads ?? failures));
        await db.prepare("UPDATE sanctions_read SET progress_json = ?, next_at = ?, last_error = ? WHERE id = 1 AND next_at = ?").bind(before && JSON.stringify({ ...before, errors: before.errors + 1 }), next, String((error as Error).message).slice(0, 200), claimed).run();
        throw error;
      }
    } catch (error) {
      console.error("authority: the sanctions list was not read:", (error as Error).message);
      return "failed";
    }
  }

  /** The names to compare: every registered supplier's. */
  async #names(): Promise<string[]> {
    const { results } = await this.deps.db.prepare("SELECT DISTINCT name FROM vendors ORDER BY name").all<{ name: string }>();
    return results.map(({ name }) => name);
  }

  /** Was every one of them compared with the list in use? */
  async #compared(names: readonly string[]): Promise<boolean> {
    const { results } = await this.deps.db.prepare("SELECT name FROM sanctions_results").all<{ name: string }>();
    const compared = new Set(results.map((r) => r.name));
    return names.every((name) => compared.has(name));
  }

  async #get(url: string, first: number, last: number): Promise<Response> {
    try {
      return await this.deps.fetch(url, { cache: "no-store", redirect: "manual", headers: { range: `bytes=${first}-${last}`, "user-agent": USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (error) {
      throw new Error(`no answer from ${new URL(url).hostname}: ${(error as Error).message}`, { cause: error });
    }
  }

  /** Bytes `first` to `last` of a file. */
  async #ask(file: 0 | 1, first: number, last: number): Promise<Response> {
    let response = await this.#get(FILES[file], first, last);
    // The Treasury sends every reader on to its storage, at an address that holds for a while only.
    const to = response.status === 302 ? new URL(response.headers.get("location") ?? "", FILES[file]) : null;
    if (to) {
      await response.body?.cancel();
      if (to.protocol !== "https:" || !to.hostname.endsWith(".amazonaws.com")) throw new Error(`the Treasury sent us to ${to.hostname}`);
      response = await this.#get(to.href, first, last);
    }
    if (response.status === 206) return response;
    // A whole file, or a web page: too much to read at once. Don't.
    await response.body?.cancel();
    // Past the end of what is now a shorter file.
    if (response.status === 416) throw new Unusable("the files changed while they were read");
    throw new Error(`${to ? "the Treasury's storage" : "the Treasury"} answered ${response.status}`);
  }

  /** What tells this version of a file from any other. */
  async #etag(file: 0 | 1): Promise<string> {
    const response = await this.#ask(file, 0, 0);
    await response.body?.cancel();
    const etag = response.headers.get("etag");
    if (!etag) throw new Error("the Treasury's answer has no ETag");
    return etag;
  }

  /** Read the next part into `p`. True when it was the last one of the last file. */
  async #next(p: Progress): Promise<boolean> {
    const response = await this.#ask(p.file, p.offset, p.offset + p.part_bytes - 1);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    const etag = response.headers.get("etag");
    const modified = Date.parse(response.headers.get("last-modified") ?? "");
    if (!range || !etag || Number.isNaN(modified) || Number(range[1]) !== p.offset) throw new Unusable("the answer doesn't say which part of which file it is");
    if (p.etags[p.file] !== etag) throw new Unusable("the files changed while they were read");
    const bytes = new Uint8Array(await response.arrayBuffer());
    const size = Number(range[3]);
    if (bytes.length !== Number(range[2]) - p.offset + 1) throw new Error("the part arrived incomplete");
    const ends = p.offset + bytes.length === size;
    // The Treasury's files end with the old end-of-file mark. Without it, this is not all of the file.
    if (ends && bytes.at(-1) !== 0x1a) throw new Unusable("the file has no end mark");
    const length = ends ? bytes.length - 1 : bytes.lastIndexOf(0x0a) + 1;
    if (length === 0 && !ends) throw new Unusable("a line is longer than a part");
    const part = bytes.subarray(0, length);
    readLines(p, new TextDecoder("utf-8", { fatal: true }).decode(part));

    const before = new TextEncoder().encode(p.digest);
    const joined = new Uint8Array(before.length + part.length);
    joined.set(before);
    joined.set(part, before.length);
    p.digest = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", joined)));
    // The newer of the two files' dates: either can change alone.
    const date = iso(modified).slice(0, 10);
    if (p.list_date === null || date > p.list_date) p.list_date = date;
    p.offset += length;
    if (!ends) return false;
    if (p.file === 1) return true;
    p.file = 1;
    p.offset = 0;
    return false;
  }

  /**
   * GET /api/sanctions-list, for anyone: how old the list in use is, and how far a new one has come. No
   * name, and nothing about any purchase.
   */
  async status(): Promise<SanctionsListStatus> {
    const row = await this.deps.db.prepare("SELECT l.checked_at, l.list_date, l.entries, l.other_names, r.failures, r.last_error, json_extract(r.progress_json, '$.started_at') AS started_at, json_extract(r.progress_json, '$.entries') AS entries_read, json_extract(r.progress_json, '$.other_names') AS other_names_read, json_extract(r.progress_json, '$.part_bytes') AS part_bytes FROM sanctions_read r LEFT JOIN sanctions_list l ON l.id = 1 WHERE r.id = 1").first<Pick<ListRow, "list_date" | "entries" | "other_names"> & { checked_at: string | null; failures: number; last_error: string | null; started_at: string | null; entries_read: number; other_names_read: number; part_bytes: number }>();
    if (!row) return { source: "OFAC_SDN", status: "missing", failures: 0 };
    const age = row.checked_at === null ? 0 : this.deps.now() - Date.parse(row.checked_at);
    return {
      source: "OFAC_SDN",
      status: row.checked_at === null ? "missing" : usable(age) ? "current" : "too_old",
      ...(row.checked_at === null ? {} : { checked_at: row.checked_at, age_minutes: Math.max(0, Math.floor(age / 60_000)), list_date: row.list_date, entries: row.entries, other_names: row.other_names }),
      failures: row.failures,
      ...(row.last_error === null ? {} : { last_error: row.last_error }),
      ...(row.started_at === null ? {} : { reading: { started_at: row.started_at, entries: row.entries_read, other_names: row.other_names_read, part_bytes: row.part_bytes } })
    };
  }

  /** What the list in use says about one name, now. */
  async screen(name: string): Promise<Screening> {
    const row = await this.deps.db.prepare("SELECT l.digest, l.list_date, l.checked_at, r.result, r.entries_json FROM sanctions_list l LEFT JOIN sanctions_results r ON r.name = ? WHERE l.id = 1").bind(name).first<Pick<ListRow, "digest" | "list_date" | "checked_at"> & { result: NameResult["result"] | null; entries_json: string | null }>();
    if (!row) return { result: "unavailable", list: { source: "OFAC_SDN", status: "missing" } };
    const age = this.deps.now() - Date.parse(row.checked_at);
    const current = usable(age);
    const entries = JSON.parse(row.entries_json ?? "[]") as number[];
    const list: SanctionsList = { source: "OFAC_SDN", status: current ? "current" : "too_old", checked_at: row.checked_at, list_date: row.list_date, digest: row.digest, ...(entries.length > 0 ? { entries } : {}) };
    // An old list can still tell that a name is on it. It can't tell that a name isn't.
    if (row.result === null || (row.result === "clear" && !current)) return { result: "unavailable", list };
    return { result: row.result, list };
  }
}
