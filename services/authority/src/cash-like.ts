/**
 * The fixed rule for gift cards and other items that work like cash: is there one in this purchase?
 * If so, the policy asks for the owner, whatever the amount (policy-guard, CASH_LIKE_NEEDS_OWNER).
 *
 *   - No model is asked, and nothing the outside check or an agent says can clear an item.
 *   - It reads what the requester asked for and, once a supplier is chosen, what that supplier signed.
 *     Harmless words in the request don't help when the supplier's own title says "gift card".
 *   - In doubt it asks: a "gift card holder" goes to the owner too.
 *
 * Known limit: words. An item that neither the request nor the signed quote names as one of these
 * matches nothing, and neither does one described in another language.
 */
import { REASON_CODE_CATALOGUE, type QuoteLine, type ReasonCode, type ReceiptCheck, type RequisitionItem } from "@spendwrit/contracts";

const CODE = "CASH_LIKE_NEEDS_OWNER" satisfies (typeof REASON_CODE_CATALOGUE)[number]["code"] & ReasonCode;

const BRAND = "amazon|american express|amex|app store|apple|doordash|ebay|google play|itunes|master ?card|netflix|nintendo|paypal|playstation|roblox|spotify|starbucks|steam|target|uber|visa|walmart|xbox";
/** Equipment that takes or holds cards, not a card with money on it. */
const NOT_EQUIPMENT = "(?! (?:machine|reader|terminal)s?\\b)";

/** An amount between the brand and the word: "Amazon $25 card". */
const AMOUNT = "(?:(?:\\d+|dollars?|usd) )*";

/** Matched on lower-case words with single spaces between them (see `words`). */
const PATTERNS: readonly RegExp[] = [
  // Gift cards, under their usual names. "giftcard" also covers a supplier's SKU.
  new RegExp(`\\be?gift ?(?:(?:${BRAND}|debit|digital|e|electronic|prepaid|reloadable|shop|store) )?${AMOUNT}(?:card|cert|certificate|cheque|check|code|coupon|credit|token|voucher)s?\\b`),
  new RegExp(`\\be ?gifts?\\b|\\b(?:${BRAND}) ${AMOUNT}gifts?\\b(?! (?:bag|basket|box|tag|wrap)(?:s|es)?\\b)`),
  /\b(?:american express|amex|master ?card|visa) gifts?\b/,
  /\be?vouchers?\b/,
  new RegExp(`\\b(?:${BRAND}) ${AMOUNT}(?:e ?)?(?:balance|card|code|credit|top ?up|wallet)s?\\b(?! card)${NOT_EQUIPMENT}`),
  /\b(?:merchant|shop|store) credits?\b/,
  // Cards that hold money.
  /\bpre ?(?:loaded|paid|pay) (?:[a-z0-9]+ ){0,3}(?:amex|card|debit|mastercard|visa)s?\b/,
  new RegExp(`\\b(?:calling|cash|debit|fuel|gas|petrol|phone|reloadable|stored value|top ?up|travel money) cards?\\b${NOT_EQUIPMENT}`),
  /\b(?:airtime|(?:mobile|phone) (?:credit|top ?up)s?)\b/,
  // Cash itself, and paper that stands for it. "Cash register" and "cash box" are neither.
  // Only a text that is nothing but "petty cash box" is let through: "petty cash box, $300" is not.
  /^(?!petty cash (?:book|box|log|pad|slip|tin)(?:s|es)?$).*\bpetty cash\b/,
  /\bcash (?:advance|award|bonus|equivalent|float|gift|payment|prize|reward|tip|withdrawal)(?:s|es)?\b/,
  /\bcash(?=$| (?:and(?! carry\b)|as|dollars?|for|from|in|on hand|or|to|usd|\d))/,
  /\b(?:bank ?notes?|foreign currency|money orders?|bank drafts?)\b/,
  /\b(?:cashiers?|certified|travell?ers?) (?:check|cheque)s?\b/,
  // Bought as an item. A text that is nothing but "payment by bank transfer" says how to pay.
  /^(?!(?:paid|pay|payable|payment) (?:by|via) (?:bank|money|wire) transfers?$).*\b(?:bank|money|wire) transfers?\b|\b(?:western union|moneygram)\b/,
  // Digital money, bullion and tickets that pay out.
  /\b(?:bitcoins?|btc|crypto|crypto ?currenc(?:y|ies)|ethereum|litecoins?|stable ?coins?|usdc|usdt)\b/,
  /\bbullion\b|(?<!\bchocolate )\b(?:gold|platinum|silver) (?:bar|coin|ingot)s?\b(?! (?:soap|stool|towel)s?\b)/,
  /\b(?:lottery tickets?|scratch ?cards?)\b/
];

/** Capitals, accents, wide letters, hyphens, punctuation and invisible characters don't matter; "GIFTCARD50" is two words. */
function words(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}'’]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/([a-z])(?=\d)|(\d)(?=[a-z])/g, "$1$2 ")
    .trim();
}

export function isCashLike(text: string): boolean {
  const plain = words(text);
  return PATTERNS.some((pattern) => pattern.test(plain));
}

type Asked = Pick<RequisitionItem, "description" | "requirements">;
type Quoted = Pick<QuoteLine, "sku" | "title" | "attributes">;

/** Does the purchase hold a cash-like item, in what was asked for or in what the chosen supplier signed? */
export function hasCashLikeItem(items: readonly Asked[], lines: readonly Quoted[] = []): boolean {
  return [...items.flatMap((i) => [i.description, ...i.requirements]), ...lines.flatMap((l) => [l.sku, l.title, ...(l.attributes ?? [])])].some(isCashLike);
}

/** What the signed receipt says about this rule. */
export function cashLikeCheck(found: boolean): ReceiptCheck {
  return found ? { check: "policy.no_cash_like_item", result: "fail", reason_code: CODE } : { check: "policy.no_cash_like_item", result: "pass" };
}
