/** Synthetic sanctions lists for tests and the evaluation: invented entries only, never a real person's or company's name. */
import type { D1DatabaseLike } from "../src/d1.js";
import { NameCheck, normalizeName } from "../src/sanctions-match.js";
import { useList } from "../src/sanctions.js";

export const SYNTHETIC_LIST = ["SYNTHETIC SDN ENTRY 0001", "ZZYZX IMAGINARY HOLDINGS LTD", "EXAMPLE, Placeholder Q."];

/** One name against a list whose entries are numbered from 900001. */
export function compare(name: string, list: readonly string[]) {
  const check = new NameCheck(name);
  list.forEach((entry, i) => check.compare(900_001 + i, normalizeName(entry)));
  return check.result;
}

/** Put a list into use, read at `now_ms` and published the day before, for every registered supplier. */
export async function loadList(db: D1DatabaseLike, now_ms: number, names: readonly string[] = SYNTHETIC_LIST): Promise<void> {
  const { results } = await db.prepare("SELECT DISTINCT name FROM vendors").all<{ name: string }>();
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  await db.batch(useList(db, { digest: "SYNTHETIC-LIST-SYNTHETIC-LIST-SYNTHETIC-000", source: "synthetic", list_date: at(now_ms - 86_400_000).slice(0, 10), checked_at: at(now_ms), entries: names.length, other_names: 0 }, results.map(({ name }) => ({ name, ...compare(name, names) }))));
}
