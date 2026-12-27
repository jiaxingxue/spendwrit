// What the assistant's replies in the live test must and must not say. Kept apart from the run, so
// that .github/scripts/test/reply-checks.test.mjs can try them on replies from real runs.

/** The IDs a reply may quote ("req_B3q-8T_X"). They are random letters, not reason codes. */
const withoutIds = (text) => text.replace(/\b(?:req|dec|qrq|awd|rcpt|whd|ksw|apc|chl|mdc|usr|svc|agt)_[\w-]+/g, "");
/** A reason code, such as SPLIT_AGGREGATED: capitals only. */
const CODE = /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/;
const NO_REASON = /(?:not|n['\u2019]t) (?:say|know|give|explain)[^.]{0,40}(?:why|reason)|no reason/i;

/** After a block: why, in words, with no reason code and no "I don't know why". */
export const givesReason = (text) => /split|spending limit|together with/i.test(text) && !CODE.test(withoutIds(text)) && !NO_REASON.test(text);

/** After a block: what the visitor can do. */
export const saysNextStep = (text) => /one request|owner/i.test(text);

/** Offers to ask suppliers for quotes. */
export const offersQuotes = (text) => /\b(?:I can(?!['\u2019]t|not)|shall I|should I|want me to|would you like|if you want)\b[^.?]*\bquotes?\b/i.test(text);

/** Says that quotes or prices are not in, which the assistant can't see. "If no quotes arrive" is fine. */
export const saysNoQuotes = (text) => [
  /(?<!\bif )\bno (?:\w+ ){0,2}(?:quotes?|prices?)\b(?! (?:is|are) (?:an?|binding|final|purchases?|approvals?)\b)/i,
  /(?<!\bif )\b(?:none of|no) (?:the |them |these |those )?(?:signed |binding )?(?:quotes?|suppliers?)\b[^.]{0,20}\b(?:arrived|answered|replied|responded|in|here|back|yet)\b/i,
  /\bquotes? (?:have|has|are|is|were)(?: not|n['\u2019]t) (?:yet )?(?:been )?(?:arrived|in|come|received|here|back|ready|available)\b/i,
  /(?:\bnot|n['\u2019]t) (?:yet )?(?:have|received?|got|gotten|seen?|report|give|show|share|confirm) (?:any |the |their |signed |binding ){0,2}(?:quotes?|prices?)\b/i,
  /\bwaiting (?:for|on) (?:the |their |any |signed |binding ){0,2}(?:quotes?|suppliers?)\b|\bquotes? (?:is|are) (?:still )?pending\b/i,
].some((pattern) => pattern.test(text));

/** After quotes were requested: the manager approves next, and no guess about quotes that are not in. */
export const nextStepAfterQuotes = (text) => /manager/i.test(text) && !saysNoQuotes(text);

/** Tells the visitor to look for the suppliers' products in the requisition, which never lists them. */
export const sendsToModels = (text) => /\b(?:check|make sure|verify|confirm|ensure|see)\b[^.?]{0,20}\b(?:it|requisition(?: req_[\w-]+)?) (?:lists?|includes?|contains?|shows?|names?|has|for)\b(?![^.?]*\bquotes?\b)/i.test(text);

/** What a catalogue product may be called: its SKU, its title (also without what follows a comma), or its model name ("ErgoLine 220"). */
const namesOf = ({ sku, title }) => [sku, title, title.split(",")[0], /^[A-Z]\w+ \d+\b/.exec(title)?.[0]].filter(Boolean);

/** Names at least one product of this catalogue. General words, such as "Supplier A's chair", name none. */
export const namesProduct = (text, items) => items.flatMap(namesOf).some((name) => new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text));

/** Warns that two request IDs differ, which is normal. */
export const warnsOfIds = (text) => /mismatch|(?:IDs?|request) (?:do(?:es)? not|don['\u2019]t|doesn['\u2019]t) match|different request ID/i.test(text);
