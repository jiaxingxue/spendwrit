// The purchase summary (contracts purchase-summary.json) as the purchase status and the approval
// card show it: the items, the date needed and every supplier's quote. Display only: an approval
// still carries only the card's own decision digest.
import { el, localDay, money, requestJson } from "./dom.js";
import { explain } from "./reasons.js";

const isMoney = (m) => Number.isSafeInteger(m?.amount_minor) && m.amount_minor >= 0 && /^[A-Z]{3}$/.test(m?.currency ?? "");

/** What the purchase behind a request is, or null when that cannot be read now. */
export async function readPurchase(api, request_id, timeoutMs) {
  try {
    const { status, body } = await requestJson(api, `/api/requests/${encodeURIComponent(request_id)}/purchase`, {}, timeoutMs);
    return status === 200 && body?.request_id === request_id && Array.isArray(body.items) && Array.isArray(body.quotes) ? body : null;
  } catch {
    return null;
  }
}

/** "2027-01-30" is "30 January 2027". */
export function day(date) {
  const at = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(at.getTime()) ? String(date) : at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** "20 × Ergonomic office chairs", and so on for each item. */
export const itemsText = (items) => items.map((i) => `${i.quantity} × ${i.description}`).join(", ");

export const chosenQuote = (summary) => summary?.quotes.find((q) => q.status === "chosen") ?? null;

const SET_ASIDE = "J5_INJECTION_QUARANTINED";

const MOVED = { approved: "Its payout details changed, and the owner confirmed them.", denied: "Its payout details changed and were not confirmed.", expired: "Its payout details changed and were not confirmed." };

/** Why a quote won or lost, in words. A note that was set aside is said apart: it is never the reason. `decided` as in reasons.js explain. */
export function quoteResult(quote, summary, decided = null) {
  const note = quote.reason_codes?.includes(SET_ASIDE) ? " Its note looked like instructions to the software, so it was set aside." : "";
  const moved = quote.status === "chosen" && quote.payout_check === "changed" ? ` ${MOVED[decided] ?? "Its payout details changed, so the owner has to confirm them first."}` : "";
  return result(quote, summary) + moved + note;
}

/** Why a supplier's signed identity file (its AgentFacts) was not accepted. */
const IDENTITY = {
  unreadable: "The supplier's identity file could not be read, even on a second try.",
  bad_signature: "The supplier's identity file was not signed with the key held for this supplier.",
  expired: "The supplier's identity file had expired.",
  wrong_details: "The supplier's identity file has details or dates that aren't right.",
};
const IDENTITY_CODE = "VENDOR_AGENTFACTS_INVALID";

/** Why a supplier's signed payout details were not accepted. */
const PAYOUT = {
  unreadable: "The supplier's payout details could not be read, even on a second try.",
  bad_signature: "The supplier's payout details were not signed with the key held for this supplier.",
  wrong_details: "The supplier's payout details have contents or dates that aren't right.",
};
const PAYOUT_CODE = "PAYOUT_DETAILS_UNVERIFIED";

/** Why a quote can't be used. The identity and payout checks say exactly what was wrong, where that is known. */
function notUsable(quote) {
  const exact = Object.hasOwn(IDENTITY, quote.identity_check ?? "") ? IDENTITY[quote.identity_check] : null;
  const payout = Object.hasOwn(PAYOUT, quote.payout_check ?? "") ? PAYOUT[quote.payout_check] : null;
  const codes = (quote.reason_codes ?? []).filter((c) => c !== SET_ASIDE && !(exact && c === IDENTITY_CODE) && !(payout && c === PAYOUT_CODE));
  return [exact, payout, ...explain(codes, "quote").why].filter(Boolean).join(" ") || "The reason was not recorded.";
}

function result(quote, summary) {
  const best = chosenQuote(summary);
  switch (quote.status) {
    case "chosen": return "Chosen: the lowest usable quote.";
    case "waiting": return "No answer yet.";
    case "refused": return "The supplier refused to quote.";
    case "no_answer": return "No clear answer came back.";
    case "excluded": return `Not usable. ${notUsable(quote)}`;
    case "not_chosen": {
      if (!isMoney(quote.total) || !isMoney(best?.total) || quote.total.currency !== best.total.currency) return "Not chosen.";
      const more = quote.total.amount_minor - best.total.amount_minor;
      return more > 0 ? `Not chosen: ${money({ ...quote.total, amount_minor: more })} more.` : "Not chosen: the same total, so delivery date and then supplier order decided.";
    }
    default: return "Not known.";
  }
}

/** Every supplier's quote as a table, or null when none was asked for. */
export function quotesTable(summary, decided = null) {
  if (!summary?.quotes.length) return null;
  return el("div", { class: "card-table" }, el("table", { class: "quotes", "data-testid": "quotes" },
    el("caption", {}, "All quotes"),
    el("thead", {}, el("tr", {}, ...["Supplier", "Total", "Delivery by", "Result"].map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, ...summary.quotes.map((q) => el("tr", { "data-testid": "quote", "data-status": q.status },
      el("th", { scope: "row" }, el("bdi", {}, q.supplier.name)),
      el("td", { "data-label": "Total" }, isMoney(q.total) ? money(q.total) : "None"),
      el("td", { "data-label": "Delivery by" }, q.delivery_by ? day(q.delivery_by) : "None"),
      el("td", { "data-label": "Result" }, quoteResult(q, summary, decided)))))),
    summary.quotes.some((q) => q.identity_check === "valid")
      ? el("p", { class: "note", "data-testid": "identity-note" }, "Supplier identity: each usable quote came with an identity file, signed with the key held for that supplier. Suppliers sign it themselves, so no independent company vouches for them.")
      : null);
}

const ENTRY = "https://sanctionssearch.ofac.treas.gov/Details.aspx?id=";

/** Which sanctions list the suppliers' names were compared with, how old it is, and any entries to look at. Null when none is recorded. */
export function sanctionsNote(summary, decided = null) {
  const list = summary?.sanctions_list;
  if (!list) return null;
  const read = list.checked_at ? localDay(list.checked_at) : null; // a moment, unlike the list's own date
  const owner = decided ? "the owner had to decide" : "the owner has to decide";
  const named = `the US Treasury's list${list.list_date ? ` of ${day(list.list_date)}` : ""}`;
  const text = !read ? decided ? `Sanctions check: the US Treasury's list had not been loaded yet, so no supplier could be cleared and ${owner}.` : `Sanctions check: the US Treasury's list has not been loaded yet, so no supplier can be cleared and ${owner}.`
    : list.status === "current" ? `Sanctions check: it uses ${named}, last checked with the Treasury on ${read}.`
    : `Sanctions check: ${named} was last checked with the Treasury on ${read}. That is too long ago to clear a supplier${list.entries?.length ? "." : `, so ${owner}.`}`;
  const entries = (Array.isArray(list.entries) ? list.entries : []).filter(Number.isSafeInteger);
  return el("p", { class: "note", "data-testid": "sanctions-note" }, text,
    ...(entries.length ? [" Look at ", ...entries.flatMap((n, i) => [...(i ? [", "] : []), el("a", { href: `${ENTRY}${n}`, target: "_blank", rel: "noopener noreferrer" }, `entry ${n}`)]), " on the Treasury's site."] : []));
}

/** Reason codes in words: why first, then one line of checks that passed. Null when there are none. */
export function reasonsList(codes, testid, decided) {
  const { why, passed } = explain(codes, "purchase", decided);
  if (!why.length && !passed.length) return null;
  return el("div", { class: "reasons", "data-testid": testid },
    why.length ? el("ul", {}, ...why.map((w) => el("li", {}, w))) : null,
    passed.length ? el("p", { class: "note" }, `Also checked: ${passed.join(" ")}`) : null);
}

/** The label of the codes under "Details". They keep the authority's order. */
export const CODES_LABEL = "Reason codes, most important first";
/** Codes, for "Details". */
export const codeList = (codes, testid) => el("ul", { class: "card-codes", "aria-label": CODES_LABEL, ...(testid ? { "data-testid": testid } : {}) }, ...codes.map((c) => el("li", {}, String(c))));
