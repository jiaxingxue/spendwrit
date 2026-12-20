/**
 * Strict RFC 3339 UTC timestamp parse (the contracts `timestamp`: date-time ending in Z).
 * `Date.parse` is lenient (it accepts "Jan 12 2027", missing zones as local time, rolled-over
 * dates such as February 30), so the split window uses this instead. Fractional seconds beyond
 * milliseconds are truncated, which can only widen the window (stricter).
 */
const RFC3339_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

/** Milliseconds since the epoch, or throws on anything that is not a valid RFC 3339 UTC timestamp. */
export function parseRfc3339Utc(value: string): number {
  const match = typeof value === "string" ? RFC3339_UTC.exec(value) : null;
  if (!match) {
    throw new Error(`invalid RFC 3339 UTC timestamp: ${JSON.stringify(value)}`);
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const ms = Number((match[7] ?? "").padEnd(3, "0").slice(0, 3));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`invalid RFC 3339 UTC timestamp: ${JSON.stringify(value)}`);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}
