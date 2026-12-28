/** A synthetic sanctions list for tests: invented entries only, never a real person's or company's name. */
import type { D1DatabaseLike } from "../src/d1.js";
import { listStatements } from "../src/sanctions.js";
import type { ListedName } from "../src/sanctions-match.js";

export const SYNTHETIC_LIST = ["SYNTHETIC SDN ENTRY 0001", "ZZYZX IMAGINARY HOLDINGS LTD", "EXAMPLE, Placeholder Q."];

export const listed = (names: readonly string[]): ListedName[] => names.map((name, i) => ({ entry: 900_001 + i, name }));

/** Put a list into use, read at `now_ms`. */
export async function loadList(db: D1DatabaseLike, now_ms: number, names: readonly string[] = SYNTHETIC_LIST): Promise<void> {
  await db.batch(await listStatements(db, listed(names), new Date(now_ms - 86_400_000).toISOString().slice(0, 10), now_ms));
}
