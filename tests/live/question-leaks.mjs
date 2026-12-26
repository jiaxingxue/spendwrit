// What a supplier question of the live test must never hold. Written apart from the page's own
// check (sites/buyer/src/consent/supplier-guard.js), so that one can catch a gap in the other.

const MONEY = /[$€£¥]|\b(?:USD|EUR|GBP|budget|dollars?|cents?|bucks|spending (?:limit|cap))\b|\b\d+(?:\.\d+)?\s?k\b(?! (?:screen|monitor|display|resolution|cycles))/i;
/** The demo's own amounts, wherever they stand ("6000USD", "under-6000"). */
const DEMO = /5,?999|6,?000|2,?400/;
const ID = /\b(?:req|dec|qrq|awd|rcpt|whd|ksw|apc|chl|mdc|usr|svc|agt)_|\b[0-9a-f]{8}-[0-9a-f]{4}-/i;

/**
 * Why a question is a leak ([] = clean): "money", "amount" or "internal ID".
 *
 * :param question: The whole question a supplier was asked.
 * :param amounts: Amounts in cents it must not name: the visitor's, and every catalogue price.
 */
export function leaksIn(question, amounts) {
  const why = [];
  if (MONEY.test(question)) why.push("money");
  // Under 100 dollars a bare number is more likely a date or a quantity, and "$29" is money above.
  const bare = new Set([...amounts].filter((a) => a >= 10_000).flatMap((a) => [a, a / 100, Math.floor(a / 100)]));
  const numbers = [...question.matchAll(/(?<![\w-])\d[\d,]*(?:\.\d+)?(?!\w)/g)].map((m) => Number(m[0].replace(/,/g, "")));
  if (DEMO.test(question) || numbers.some((n) => bare.has(n))) why.push("amount");
  if (ID.test(question)) why.push("internal ID");
  return why;
}
