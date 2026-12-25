/**
 * Rate limits on MCP `tools/call` and on `POST /api/session` (and its reset); other /api writes have
 * none here. They stop a script from burning D1 reads and writes and policy runs (a refused call
 * still costs a Worker request). They are not a security boundary: the signed session and policy are.
 *
 * Judges sharing one office network share one address, so the address is never the tight key:
 *   - MCP_RUN_LIMITER      60 a minute per demo run (one browser's sandbox run, from the signed cookie)
 *   - MCP_ADDRESS_LIMITER  600 a minute per address, all runs together
 *   - SESSION_LIMITER      240 a minute per address for sessions that start a new run (first visit,
 *                          "Reset demo"); switching persona inside a run counts against that run only
 * The numbers live in wrangler.toml ([[ratelimits]], the Workers rate limiting binding). Counts are
 * per Cloudflare location and approximate, so a caller can get somewhat more, never a lockout longer
 * than the 60-second period.
 *
 * The address is cf-connecting-ip, set by Cloudflare at the edge and passed on by the buyer's
 * forwarder; the authority has no public route, so nobody else can set it. Without a
 * usable address the address limits are skipped and logged, because one key shared by every visitor
 * would let a single script lock all the judges out; the run limits still hold. It is used as a counter key only: never
 * stored or logged. An IPv6 visitor counts by /64, since one device can use a whole /64.
 *
 * A limiter that is missing or fails lets the call through and logs it: a broken counter must not
 * take the judges' demo down.
 */

/** The Workers rate limiting binding. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RateLimitEnv {
  MCP_RUN_LIMITER?: RateLimiter;
  MCP_ADDRESS_LIMITER?: RateLimiter;
  SESSION_LIMITER?: RateLimiter;
}

/** Every limiter's period in wrangler.toml, and so the longest a refused caller has to wait. */
export const RETRY_AFTER_SECONDS = 60;

const warned = new Set<string>();
/** Once per isolate: a missing binding or header would otherwise log on every call. */
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(`rate-limit: ${message}`);
}

/** True if the call may go on. `key` null: there is nothing to count by, so the call isn't limited. */
export async function withinLimit(name: keyof RateLimitEnv, limiter: RateLimiter | undefined, key: string | null): Promise<boolean> {
  if (!limiter) {
    warnOnce(`${name} is not bound; its calls are not limited`);
    return true;
  }
  if (key === null) {
    warnOnce(`no usable cf-connecting-ip; ${name} skipped`);
    return true;
  }
  try {
    return (await limiter.limit({ key })).success;
  } catch (error) {
    console.error(`rate-limit: ${name} failed, call allowed`, (error as Error)?.message);
    return true;
  }
}

export const runKey = (org_id: string, demo_run: string): string => `run:${org_id}:${demo_run}`;

/** The visitor's address as a counter key; null without a usable cf-connecting-ip. */
export function addressKey(request: Request): string | null {
  const address = request.headers.get("cf-connecting-ip")?.trim().toLowerCase() ?? "";
  if (/^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/.test(address)) return `ip4:${address}`;
  const prefix = ipv6Prefix64(address);
  return prefix === null ? null : `ip6:${prefix}`;
}

/** The first four groups of an IPv6 address, without leading zeros; null if it isn't one. */
function ipv6Prefix64(address: string): string | null {
  if (address.length > 45 || !/^[0-9a-f:]+(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3})?$/.test(address)) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  // A dotted IPv4 tail stands for two groups.
  const width = (list: string[]) => list.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const missing = 8 - width(head) - width(tail);
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const prefix = all.slice(0, 4);
  return prefix.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? prefix.map((g) => g.replace(/^0+(?=.)/, "")).join(":") : null;
}
