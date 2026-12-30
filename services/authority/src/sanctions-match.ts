/**
 * Comparing a supplier's name with the names on the sanctions list. Pure and deterministic: no model,
 * no network. It never decides alone that a near match is fine; that is a person's call.
 *
 *   match      the same words, whatever their order, case, accents or punctuation. It blocks.
 *   grey_band  close: the same but for a legal form ("Ltd"), a few letters, or extra words. A person looks.
 *   clear      neither.
 */
import type { OfacResult } from "@spendwrit/contracts";

export interface NameResult {
  result: Exclude<OfacResult, "unavailable">;
  /** The Treasury's entry numbers behind a match or near match, at most MAX_ENTRIES. */
  entries: number[];
}

const MAX_ENTRIES = 5;
/** At most this share of the letters may differ in a near match: a typo and another ending, such as SUPLIER C GENERAL SUPPLY for SUPPLIER C GENERAL SUPPLIES. */
const MAX_DIFFERENCE = 0.2;

/** Raise this when the rules below change: every name is then compared again. */
export const MATCHER_VERSION = 2;

const LEGAL_FORMS = new Set("AG AS BV CO COMPANY CORP CORPORATION GMBH INC INCORPORATED JSC LIMITED LLC LLP LTD NV OAO OOO PJSC PLC PTE PTY SA SAL SARL SPA SRL".split(" "));

/** Upper case, no accents, no punctuation, single spaces. The demo's "(synthetic)" label is no part of a name. */
export function normalizeName(name: string): string {
  const plain = /^[\x20-\x7e]*$/.test(name) ? name : name.normalize("NFKD").replace(/\p{M}/gu, "");
  return plain
    .replace(/\(synthetic\)/gi, " ")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/['’.]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

interface Forms {
  sorted: string;
  /** Without legal forms and "the". */
  core: string[];
  /** The core in the order written, and in alphabetical order, both with no spaces. */
  joined: string;
  joinedSorted: string;
}

function forms(normalized: string): Forms {
  const words = normalized.split(" ");
  const kept = words.filter((w) => !LEGAL_FORMS.has(w) && w !== "THE");
  const core = kept.length > 0 ? kept : words;
  return { sorted: [...words].sort().join(" "), core, joined: core.join(""), joinedSorted: [...core].sort().join("") };
}

/** How many letters may differ between two names that are still alike. */
const allowed = (length: number) => (length < 5 ? 0 : Math.max(1, Math.floor(length * MAX_DIFFERENCE)));

/** Edit distance (a swap of two neighbours counts once), or `limit + 1` as soon as it must be more than `limit`. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let least = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      row.push(d);
      if (d < least) least = d;
    }
    if (least > limit) return limit + 1;
    before = last;
    last = row;
  }
  return last[b.length]!;
}

function alike(a: string, b: string): boolean {
  const limit = allowed(Math.max(a.length, b.length));
  return distance(a, b, limit) <= limit;
}

/** Is `name` in `words` as whole words, however either is split: "QOVEXIM" in QO VEXIM TRADING? */
function runsThrough(name: string, words: readonly string[]): boolean {
  if (name.length < 5) return false;
  return words.some((_, from) => {
    let run = "";
    for (let i = from; run.length < name.length && i < words.length; i++) run += words[i]!;
    return run === name;
  });
}

/** All words of the shorter name are in the longer one. One word alone counts only if it is long enough to mean something. */
function contains(a: readonly string[], b: readonly string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.join("").length >= (short.length === 1 ? 5 : 8) && short.every((w) => long.includes(w));
}

/**
 * A quick look that rules most of a long list out before the real comparison, and never rules out a name
 * that would have matched: every match shares a word with the name, begins with a piece of it, or lacks
 * few of its letters.
 */
function worthComparing({ core, joined }: Forms): (normalized: string) => boolean {
  const wanted = new Map<number, number>();
  for (let i = 0; i < joined.length; i++) wanted.set(joined.charCodeAt(i), (wanted.get(joined.charCodeAt(i)) ?? 0) + 1);
  const most = allowed(Math.ceil(joined.length / (1 - MAX_DIFFERENCE)) + 1);
  const left = new Map<number, number>();
  return (normalized) => {
    if (core.some((word) => normalized.includes(word))) return true;
    const first = normalized.split(" ", 4).find((w) => w !== "THE" && !LEGAL_FORMS.has(w));
    if (first === undefined || joined.includes(first)) return true;
    if (normalized.length < joined.length - most) return false;
    for (const [letter, n] of wanted) left.set(letter, n);
    let missing = joined.length;
    for (let i = 0; i < normalized.length; i++) {
      const n = left.get(normalized.charCodeAt(i));
      if (n) {
        left.set(normalized.charCodeAt(i), n - 1);
        missing--;
      }
    }
    return missing <= most;
  };
}

/** Compares one supplier's name with the list, a name at a time, and keeps what it found. */
export class NameCheck {
  readonly #name: Forms | null;
  readonly #candidate: (normalized: string) => boolean;

  constructor(name: string, private readonly found: { same: number[]; near: number[] } = { same: [], near: [] }) {
    const normalized = normalizeName(name);
    this.#name = normalized === "" ? null : forms(normalized);
    this.#candidate = this.#name ? worthComparing(this.#name) : () => false;
  }

  /** `normalized`: a name on the list, through normalizeName. */
  compare(entry: number, normalized: string): void {
    const x = this.#name;
    if (!x || !this.#candidate(normalized)) return;
    const y = forms(normalized);
    const to = x.sorted === y.sorted ? this.found.same : x.joinedSorted === y.joinedSorted || contains(x.core, y.core) || runsThrough(x.joined, y.core) || runsThrough(y.joined, x.core) || alike(x.joined, y.joined) || alike(x.joinedSorted, y.joinedSorted) ? this.found.near : null;
    if (to && to.length < MAX_ENTRIES && !to.includes(entry)) to.push(entry);
  }

  /** What was found so far, to go on from later. */
  get progress(): { same: number[]; near: number[] } {
    return this.found;
  }

  /** The answer, once every name was compared. A name with no letter or digit can't be cleared. */
  get result(): NameResult {
    const { same, near } = this.found;
    return { result: same.length > 0 ? "match" : near.length > 0 || !this.#name ? "grey_band" : "clear", entries: same.length > 0 ? same : near };
  }
}
