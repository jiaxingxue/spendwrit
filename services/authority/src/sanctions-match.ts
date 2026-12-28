/**
 * Comparing a supplier's name with the names on the sanctions list. Pure and deterministic: no model,
 * no network. It never decides alone that a near match is fine; that is a person's call.
 *
 *   match      the same words, whatever their order, case, accents or punctuation. It blocks.
 *   grey_band  close: the same but for a legal form ("Ltd"), a few letters, or extra words. A person looks.
 *   clear      neither.
 */
import type { OfacResult } from "@spendwrit/contracts";

/** Raise this when the rules below change: stored results of an older version are then not used. */
export const MATCHER_VERSION = 1;

/** A name on the list: the Treasury's own number for the entry, and one of its names. */
export interface ListedName {
  entry: number;
  name: string;
}

export interface NameResult {
  result: Exclude<OfacResult, "unavailable">;
  /** The Treasury's entry numbers behind a match or near match, lowest first, at most MAX_ENTRIES. */
  entries: number[];
}

const MAX_ENTRIES = 5;
/** At most this share of the letters may differ in a near match. */
const MAX_DIFFERENCE = 0.15;
const LEGAL_FORMS = new Set("AG AS BV CO COMPANY CORP CORPORATION GMBH INC INCORPORATED JSC LIMITED LLC LLP LTD NV OAO OOO PJSC PLC PTE PTY SA SAL SARL SPA SRL".split(" "));

/** Upper case, no accents, no punctuation, single spaces. The demo's "(synthetic)" label is no part of a name. */
export function normalizeName(name: string): string {
  return name
    .replace(/\(synthetic\)/gi, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/['’.]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

interface Forms {
  sorted: string;
  /** Without legal forms, in the order written and sorted. */
  core: string[];
  written: string;
  coreSorted: string;
}

function forms(normalized: string): Forms {
  const words = normalized.split(" ");
  const kept = words.filter((w) => !LEGAL_FORMS.has(w));
  const core = kept.length > 0 ? kept : words;
  return { sorted: [...words].sort().join(" "), core, written: core.join(" "), coreSorted: [...core].sort().join(" ") };
}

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
  const limit = Math.floor(Math.max(a.length, b.length) * MAX_DIFFERENCE);
  return distance(a, b, limit) <= limit;
}

/** All words of the shorter name are in the longer one. One word alone counts only as the first word of the other, and if it is long enough to mean something. */
function contains(a: readonly string[], b: readonly string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) return short[0]!.length >= 5 && long[0] === short[0];
  return short.join("").length >= 8 && short.every((w) => long.includes(w));
}

/**
 * A quick look that rules most of a long list out before the real comparison, and never rules out a name
 * that would have matched: every match shares a word with the name, or lacks few of its letters.
 */
function worthComparing(core: readonly string[]): (normalized: string) => boolean {
  const letters = core.join("");
  const wanted = new Map<number, number>();
  for (let i = 0; i < letters.length; i++) wanted.set(letters.charCodeAt(i), (wanted.get(letters.charCodeAt(i)) ?? 0) + 1);
  // The longer of two names that are alike is at most this much longer, spaces included.
  const most = Math.ceil((core.join(" ").length / (1 - MAX_DIFFERENCE)) * MAX_DIFFERENCE) + 1;
  const left = new Map<number, number>();
  return (normalized) => {
    if (core.some((word) => normalized.includes(word))) return true;
    for (const [letter, n] of wanted) left.set(letter, n);
    let missing = letters.length;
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

/** Compare one name with every name on the list. A name with no letter or digit can't be cleared. */
export function compareName(name: string, list: Iterable<{ entry: number; normalized: string }>): NameResult {
  const wanted = normalizeName(name);
  if (wanted === "") return { result: "grey_band", entries: [] };
  const x = forms(wanted);
  const candidate = worthComparing(x.core);
  const same = new Set<number>();
  const near = new Set<number>();
  for (const { entry, normalized } of list) {
    if (!candidate(normalized)) continue;
    const y = forms(normalized);
    if (x.sorted === y.sorted) same.add(entry);
    else if (x.coreSorted === y.coreSorted || contains(x.core, y.core) || alike(x.written, y.written) || alike(x.coreSorted, y.coreSorted)) near.add(entry);
  }
  const found = same.size > 0 ? same : near;
  return { result: same.size > 0 ? "match" : near.size > 0 ? "grey_band" : "clear", entries: [...found].sort((a, b) => a - b).slice(0, MAX_ENTRIES) };
}
