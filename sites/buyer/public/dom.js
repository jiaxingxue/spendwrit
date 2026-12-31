// Small helpers shared by the approver inbox and the purchase status. Values from the authority or
// a supplier go into the page through `el`, which only ever sets text and attributes, never HTML.
/* global document, AbortController, setTimeout, clearTimeout */

/** An element with attributes and children (strings become text; null is skipped). */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

/** Whole minor units and an ISO currency as text: {478080, USD} is "$4,780.80". */
export function money({ amount_minor, currency }) {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency });
  return format.format(amount_minor / 10 ** format.resolvedOptions().maximumFractionDigits);
}

/** The day of a timestamp in the visitor's own time zone: "30 January 2027". A plain date has no time zone: use quotes.js day. */
export const localDay = (timestamp) => new Date(timestamp).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** A timestamp in the visitor's own time zone: "30 January 2027, 5:00 PM". */
export function when(timestamp) {
  const at = new Date(timestamp);
  return `${localDay(timestamp)}, ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

/** A time of day in the visitor's own time zone, for "checked" lines. */
export function clock(ms = Date.now()) {
  return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/**
 * A same-origin JSON call with a time limit: { status, body, headers }, where body is null when it
 * is not JSON. Throws when there is no complete answer (network error or timeout).
 */
export async function requestJson(api, path, init = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await api(path, { credentials: "same-origin", redirect: "error", ...init, headers: { accept: "application/json", ...init.headers }, signal: controller.signal });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body, headers: response.headers };
  } finally {
    clearTimeout(timer);
  }
}

/** What the authority knows about a request, or null when that cannot be read now. */
export async function readStatus(api, request_id, timeoutMs) {
  try {
    const { status, body, headers } = await requestJson(api, `/api/requests/${encodeURIComponent(request_id)}/status`, {}, timeoutMs);
    return status === 200 && body?.request_id === request_id && typeof body.state === "string" ? { ...body, network: headers.get("spendwrit-card-network-label") } : null;
  } catch {
    return null;
  }
}
