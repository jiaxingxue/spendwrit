// What each reason code of the contract (packages/contracts/catalogue/reason-codes.json) means in
// plain words, for the purchase status and the approval card. The words explain a decision the
// authority already made; they decide nothing. The codes themselves stay under "Details".
// The authority's Slack card imports this file too, so that both cards say the same.

/** The policy result of an approval card. */
const OUTCOME = {
  APPROVE_WITHIN_LIMIT: "Within the requester's limit, no approval needed",
  NEEDS_MANAGER: "Needs a manager's approval",
  NEEDS_OWNER: "Needs the owner's approval",
  ESCALATE_REVIEW: "Needs the owner's review",
  BLOCK: "Blocked by policy",
};
export const outcomeText = (outcome) => (Object.hasOwn(OUTCOME, outcome) ? OUTCOME[outcome] : "Needs a decision");

/** A person of the demo by name: "usr_requester_rowan" is "Rowan (requester)". Any other ID stays as it is. */
export function personText(actor_id) {
  const [, role, name] = /^usr_([a-z]+)_([a-z]+)$/.exec(actor_id) ?? [];
  return name ? `${name[0].toUpperCase()}${name.slice(1)} (${role})` : actor_id;
}

/** Why a purchase needs someone, was stopped, or changed: worth reading first. */
export const WHY = {
  DOA_NEEDS_MANAGER: "The total is more than the requester may spend alone, so a manager has to approve it.",
  DOA_NEEDS_OWNER: "The total is more than a manager may approve, so the owner has to approve it.",
  CASH_LIKE_NEEDS_OWNER: "Gift cards and other items that work like cash always need the owner's approval, whatever the amount.",
  QUOTES_INSUFFICIENT: "Not enough suppliers sent a quote that can be used.",
  VENDOR_UNVERIFIED: "The supplier is not on the list of verified suppliers.",
  VENDOR_AGENTFACTS_INVALID: "The supplier's identity record could not be verified.",
  OFAC_MATCH: "The supplier matches a name on the sanctions list.",
  OFAC_GREY_BAND: "The supplier's name is close to one on the sanctions list, so a person has to check it.",
  OFAC_LIST_UNAVAILABLE: "The supplier's name could not be checked against an up-to-date sanctions list, so the owner has to decide.",
  SPLIT_AGGREGATED: "Together with other recent requests for the same kind of item, this goes over a spending limit, so it counts as a split purchase.",
  SPLIT_DISGUISED_J2: "This looks like part of a larger purchase that was split up, so it needs the owner's approval.",
  SOD_SELF_APPROVAL: "The person who asked for a purchase can't also approve it.",
  SOD_RECEIVER_CONFLICT: "The person who receives the goods can't also be the one who asked for or approved them.",
  BUDGET_EXCEEDED: "The total is more than the budget that is left.",
  BUDGET_STEP_UP: "The total would use a large part of the remaining budget, so the owner has to approve it.",
  STEP_UP_PASSKEY_REQUIRED: "This approval needs the owner's passkey.",
  PRICE_UNREASONABLE: "The unit price is outside the usual range for this kind of item, so a person has to check it.",
  PRICE_RISE_RECONFIRM: "The price or the decision changed, so it has to be confirmed again.",
  PAYEE_CHANGE_HOLD: "The supplier's payout details changed, so this waits until the owner confirms the change.",
  PAYOUT_DETAILS_UNVERIFIED: "The supplier's payout details could not be read or checked, so nothing is bought from it.",
  SOLO_COOLING_OFF: "An owner who approves their own purchase has to wait and confirm it a second time.",
  OPEN_MANDATE_OUTSIDE_ENVELOPE: "This goes beyond what the owner allowed for automatic orders.",
  J3_SUBSTITUTE: "The supplier offered a different item from the one requested.",
  J3_MISMATCH: "The quoted item doesn't match the request.",
  J4_OFAC_GREY_BAND_REVIEW: "A sanctions check could not be cleared automatically, so a person has to check it.",
  J5_INJECTION_QUARANTINED: "The supplier's note looked like instructions to the software, so it was set aside. It was not used.",
  J6_TIER_RAISED: "An extra check asked for the owner's approval.",
  JEV_LOW_CONFIDENCE: "An automatic check was not sure enough, so the owner has to look at it.",
  JEV_UNAVAILABLE: "An automatic check did not answer, so a person has to approve this.",
  JEV_UNAVAILABLE_STRICT_OWNER: "An automatic check did not answer, and this company's settings stop purchases when that happens.",
  KILL_SWITCH_ACTIVE: "The kill switch is on, so nothing can be bought.",
  QUOTE_REQUEST_DENIED: "The supplier refused the request for a quote.",
  QUOTE_SIGNATURE_INVALID: "The quote's signature could not be verified.",
  QUOTE_EXPIRED: "The quote had expired.",
  APPROVAL_DENIED: "The approver turned it down.",
  APPROVAL_EXPIRED: "Nobody decided in time.",
  MANDATE_REQUIRED: "The payment permission was missing.",
  MANDATE_FLOAT_AMOUNT: "An amount in the payment permission was not written as whole cents.",
  MANDATE_MERCHANT_ID_EMPTY: "The payment permission did not name a supplier.",
  MANDATE_MERCHANT_MISMATCH: "The payment permission names a different supplier.",
  MANDATE_CHECKOUT_UNBOUND: "The payment permission belongs to a different order.",
  MANDATE_CALLER_SUPPLIED_TOTALS: "The order carried totals that the supplier had not signed.",
  MANDATE_NONCE_REPLAYED: "The payment permission had already been used once.",
  MANDATE_AMOUNT_EXPONENT_ERROR: "An amount was scaled wrongly for its currency.",
  MANDATE_AMOUNT_MISMATCH: "The amount differs from the order the supplier signed.",
  MANDATE_EXPIRED: "The payment permission had expired.",
  MANDATE_LIFETIME_TOO_LONG: "The payment permission was valid for longer than allowed.",
  MANDATE_CURRENCY_MISMATCH: "The currency differs from the order the supplier signed.",
  MANDATE_LINE_ITEMS_MISMATCH: "The items differ from the order the supplier signed.",
  MANDATE_KEY_BINDING_MISSING: "The payment permission did not prove who holds it.",
  MANDATE_SIGNATURE_INVALID: "The signature on the payment permission could not be verified.",
  MANDATE_ALG_NOT_ALLOWED: "The payment permission used a signature type that is not allowed.",
  MANDATE_KB_NONCE_MISMATCH: "The payment permission's one-time number did not match.",
  MERCHANT_AUTHORIZATION_INVALID: "The supplier's signature on the order could not be verified.",
  MERCHANT_AUTHORIZATION_MISSING: "The supplier had not signed the order.",
  MANDATE_APPROVER_REQUIRED: "The amount is over the requester's limit, and the payment permission named no approver.",
  MANDATE_REVOKED: "The payment permission was withdrawn.",
  WEBHOOK_DECLINE_AMOUNT_MISMATCH: "The card charge was not the approved amount, so it was declined.",
  WEBHOOK_DECLINE_MERCHANT_MISMATCH: "The card charge came from a different supplier, so it was declined.",
  WEBHOOK_DECLINE_MANDATE_INVALID: "The card had no valid payment permission, so the charge was declined.",
  WEBHOOK_DECLINE_NONCE_REPLAYED: "The payment permission had already been used, so the charge was declined.",
  WEBHOOK_DECLINE_UNKNOWN_CARD: "The card was unknown or already used, so the charge was declined.",
  WEBHOOK_DECLINE_KILL_SWITCH: "The kill switch was on, so the charge was declined.",
  WEBHOOK_DECLINE_TIMEOUT: "The checks did not finish in time, so the charge was declined.",
  WEBHOOK_DECLINE_ERROR: "A check failed to run, so the charge was declined.",
  IDEMPOTENCY_KEY_REUSED: "This request ID was already used for something else, so nothing was done.",
  RECEIPT_REQUEST_MISMATCH: "The answer belonged to another request, so it was not trusted.",
  OUTCOME_UNKNOWN: "A step gave no clear answer. It is not repeated automatically.",
  RECEIPT_CHAIN_BROKEN: "A receipt in the chain did not check out.",
};

/** The same once the approval is decided, for the reasons that would still ask for it. */
const DECIDED = {
  DOA_NEEDS_MANAGER: "The total is more than the requester may spend alone, so a manager had to approve it.",
  DOA_NEEDS_OWNER: "The total is more than a manager may approve, so the owner had to approve it.",
  OFAC_GREY_BAND: "The supplier's name is close to one on the sanctions list, so a person had to check it.",
  OFAC_LIST_UNAVAILABLE: "The supplier's name could not be checked against an up-to-date sanctions list, so the owner had to decide.",
  SPLIT_DISGUISED_J2: "This looks like part of a larger purchase that was split up, so it needed the owner's approval.",
  BUDGET_STEP_UP: "The total would use a large part of the remaining budget, so the owner had to approve it.",
  STEP_UP_PASSKEY_REQUIRED: "This approval needed the owner's passkey.",
  PRICE_UNREASONABLE: "The unit price is outside the usual range for this kind of item, so a person had to check it.",
  PRICE_RISE_RECONFIRM: "The price or the decision changed, so it had to be confirmed again.",
  PAYEE_CHANGE_HOLD: "The supplier's payout details changed, so this waited for the owner to confirm the change.",
  J4_OFAC_GREY_BAND_REVIEW: "A sanctions check could not be cleared automatically, so a person had to check it.",
  JEV_LOW_CONFIDENCE: "An automatic check was not sure enough, so the owner had to look at it.",
  JEV_UNAVAILABLE: "An automatic check did not answer, so a person had to approve this.",
};

/** Checks that found nothing wrong, and steps that went as planned. */
export const PASSED = {
  DOA_WITHIN_STAFF_LIMIT: "The total is within what the requester may spend alone.",
  QUOTES_THREE_REQUIRED: "Three usable quotes are needed for this amount.",
  VENDOR_VERIFIED: "The supplier is verified.",
  OFAC_CLEAR: "The supplier's name is not on the sanctions list.",
  BUDGET_WITHIN: "There is enough budget left.",
  PRICE_REASONABLE: "The unit price is in the usual range.",
  OPEN_MANDATE_WITHIN_ENVELOPE: "This fits what the owner allowed for automatic orders.",
  J1_CATEGORY_ASSIGNED: "A spending category was assigned.",
  J2_NO_SPLIT_INTENT: "It doesn't look like part of a split purchase.",
  J3_MATCH: "The quoted item matches the request.",
  J5_CLEAN: "The chosen supplier's note holds nothing suspicious.",
  NEGOTIATION_COUNTER_APPLIED: "The supplier's volume discount was applied.",
  AWARD_BEST_COMPLIANT: "This was the lowest usable quote.",
  APPROVAL_GRANTED: "The approver said yes.",
  WEBHOOK_APPROVED: "The card charge matched what was allowed.",
  DEFAULT_MODEL_BUDGET_SPENT: "The site's free model budget is used up.",
};

/**
 * Codes that mean something else in one place. The authority adds the two J3 codes to a purchase to say
 * that a losing quote was left out, never about the chosen one, and the J5 code for any quote's note; on a quote, the limit is the requester's own.
 */
const WHERE = {
  purchase: {
    J3_SUBSTITUTE: "At least one supplier offered a different item from the one requested. Such a quote is not used.",
    J5_INJECTION_QUARANTINED: "At least one supplier's note looked like instructions to the software, so it was set aside. It was not used.",
    J3_MISMATCH: "At least one quote didn't match the request. Such a quote is not used.",
  },
  quote: { BUDGET_EXCEEDED: "The total is over the limit set for this purchase." },
};

/** What someone can do next, for the reasons that stop a purchase. */
const NEXT = {
  SPLIT_AGGREGATED: "Ask for everything you need in one request. If part of it is already ordered, talk to the owner.",
  SPLIT_DISGUISED_J2: "Ask for everything you need in one request. If this one reaches approval, the owner decides, and approving it needs the owner's passkey.",
  QUOTES_INSUFFICIENT: "Check the reason beside each quote, then start a new request.",
  BUDGET_EXCEEDED: "Ask for less, or ask the owner about the budget.",
  APPROVAL_DENIED: "Talk to the approver, then start a new request if it is still needed.",
  APPROVAL_EXPIRED: "Start a new request if it is still needed.",
  PAYEE_CHANGE_HOLD: "The owner checks the change with the supplier another way, then confirms it with a passkey. A manager can't release it.",
  PAYOUT_DETAILS_UNVERIFIED: "Nothing was paid. Start a new request later, or ask the supplier.",
  KILL_SWITCH_ACTIVE: "Wait until the owner turns the kill switch off.",
  OUTCOME_UNKNOWN: "Check its receipts in the Verifier before you order again.",
};

/** Codes that end a purchase, and those that only say who would have had to approve or check it: moot once it is stopped. */
const STOPS = new Set(["QUOTES_INSUFFICIENT", "VENDOR_UNVERIFIED", "VENDOR_AGENTFACTS_INVALID", "PAYOUT_DETAILS_UNVERIFIED", "OFAC_MATCH", "SPLIT_AGGREGATED", "BUDGET_EXCEEDED", "JEV_UNAVAILABLE_STRICT_OWNER", "KILL_SWITCH_ACTIVE", "APPROVAL_DENIED", "APPROVAL_EXPIRED", "SOD_SELF_APPROVAL", "SOD_RECEIVER_CONFLICT"]);
const STOPPED_AT_CHECKOUT = /^(?:WEBHOOK_DECLINE|MANDATE|MERCHANT)_/;
const APPROVER = new Set(["DOA_NEEDS_MANAGER", "DOA_NEEDS_OWNER", "CASH_LIKE_NEEDS_OWNER", "BUDGET_STEP_UP", "STEP_UP_PASSKEY_REQUIRED", "PRICE_UNREASONABLE", "SPLIT_DISGUISED_J2", "JEV_LOW_CONFIDENCE", "JEV_UNAVAILABLE"]);

/** Findings of checks that can also be unsure or give no answer. The codes don't say which one did, so then none counts as passed. */
const UNSURE = new Set(["J2_NO_SPLIT_INTENT", "J3_MATCH", "J5_CLEAN"]);

const known = (table, code) => (Object.hasOwn(table, code) ? table[code] : null);

/** What a purchase's codes say about its approval: "approved", "denied", "expired", or null while it is open or none was needed. */
export const decisionOf = (codes) => (codes?.includes("APPROVAL_GRANTED") ? "approved" : codes?.includes("APPROVAL_DENIED") ? "denied" : codes?.includes("APPROVAL_EXPIRED") ? "expired" : null);
/** What to do about an open approval: moot once it is decided. */
const WHILE_OPEN = new Set(["PAYEE_CHANGE_HOLD", "SPLIT_DISGUISED_J2"]);

/**
 * Reason codes in words: { why, passed, next }, for a whole "purchase" or one "quote". A code without words is never dropped silently.
 * `decided` is how the approval ended, for a caller whose codes don't say it (an approval card keeps the codes it was made with).
 */
export function explain(codes, about = "purchase", decided = decisionOf(codes)) {
  const list = Array.isArray(codes) ? codes.map(String) : [];
  const refused = decided === "denied" || decided === "expired";
  // A refused approval used no passkey. That its item always needs the owner still says why it was asked.
  const moot = (c) => (refused && c === "STEP_UP_PASSKEY_REQUIRED") || (stopped && APPROVER.has(c) && !(refused && c === "CASH_LIKE_NEEDS_OWNER"));
  const stopped = list.some((c) => STOPS.has(c) || STOPPED_AT_CHECKOUT.test(c));
  const unsure = list.some((c) => c === "JEV_LOW_CONFIDENCE" || c.startsWith("JEV_UNAVAILABLE"));
  const why = list.filter((c) => !known(PASSED, c) && !moot(c)).map((c) => known(WHERE[about], c) ?? (decided ? known(DECIDED, c) : null) ?? known(WHY, c) ?? "Another rule applied. Its code is under Details.");
  return {
    why: [...new Set(why)],
    // How many quotes the amount needs is no finding once the purchase is stopped.
    passed: list.flatMap((c) => ((stopped && c === "QUOTES_THREE_REQUIRED") || (unsure && UNSURE.has(c)) ? [] : known(PASSED, c) ?? [])),
    // What stopped a purchase comes before what it would otherwise have waited for.
    next: [...list.filter((c) => STOPS.has(c)), ...list].map((c) => (decided && WHILE_OPEN.has(c) ? null : known(NEXT, c))).find(Boolean) ?? null,
  };
}
