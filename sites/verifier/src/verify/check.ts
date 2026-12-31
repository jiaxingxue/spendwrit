// What the Verifier page checks, without the page (page.ts draws it). Everything here runs in the
// visitor's browser: the chain is fetched from this origin, the public keys from the buyer origin
// this Verifier is pinned to, and @spendwrit/receipts recomputes every hash and signature.
// Nothing the export says about itself (its issuer, its jwks_uri) decides which keys are trusted.
import type { ChainExport, Receipt } from "@spendwrit/contracts";
import { JWKS_PATH, checkPublicEs256Jwk, parseChainExport, verifyChain, type ChainVerification, type Jwks } from "@spendwrit/receipts";

export const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The one buyer whose receipts a Verifier checks, and which of its keys may sign what. */
export interface Pins {
  issuer: `https://${string}`;
  receiptKid: RegExp;
  approverKid: RegExp;
}

/**
 * Production pins the production buyer and refuses preview keys; a PR's preview pins that PR's own
 * buyer alias and accepts only preview keys. Any other host has no pins, so nothing verifies there.
 */
export function pinsFor(origin: string): Pins | null {
  if (origin === "https://spendwrit-verifier.pages.dev") {
    return { issuer: "https://spendwrit-buyer.pages.dev", receiptKid: /^buyer-receipt-[A-Za-z0-9_-]+$/, approverKid: /^buyer-approval-[A-Za-z0-9_-]+$/ };
  }
  const pr = /^https:\/\/pr-([1-9][0-9]{0,5})\.spendwrit-pv-verifier\.pages\.dev$/.exec(origin)?.[1];
  return pr ? { issuer: `https://pr-${pr}.spendwrit-pv-buyer.pages.dev`, receiptKid: /^preview-buyer-receipt-[A-Za-z0-9_-]+$/, approverKid: /^preview-buyer-approval-[A-Za-z0-9_-]+$/ } : null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const TIMEOUT_MS = 15_000;

async function get(fetcher: Fetch, url: string, what: string): Promise<Response> {
  try {
    return await fetcher(url, { headers: { accept: "application/json" }, credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error(`${what} could not be reached. Nothing was verified; try again.`);
  }
}

export interface PinnedKeys { jwks: Jwks; receiptKids: string[]; approverKids: string[] }

/** The pinned buyer's published keys, sorted by what each may sign. Keys for other purposes are left out. */
export async function loadKeys(pins: Pins, fetcher: Fetch): Promise<PinnedKeys> {
  const response = await get(fetcher, `${pins.issuer}${JWKS_PATH}`, `The buyer's public keys at ${pins.issuer}`);
  const body = response.ok ? ((await response.json().catch(() => null)) as { keys?: unknown } | null) : null;
  if (!Array.isArray(body?.keys)) throw new Error(`The buyer's public keys at ${pins.issuer} are not available (HTTP ${response.status}). Nothing was verified.`);
  const keys = (body.keys as Jwks["keys"][number][]).filter((k) => typeof k?.kid === "string" && (pins.receiptKid.test(k.kid) || pins.approverKid.test(k.kid)) && checkPublicEs256Jwk(k).ok);
  const kids = keys.map((k) => k.kid as string);
  if (new Set(kids).size !== kids.length) throw new Error("The buyer publishes two keys under one key ID. Nothing was verified.");
  const receiptKids = kids.filter((k) => pins.receiptKid.test(k));
  if (receiptKids.length === 0) throw new Error(`${pins.issuer} publishes no receipt-signing key this Verifier accepts. Nothing was verified.`);
  return { jwks: { keys }, receiptKids, approverKids: kids.filter((k) => pins.approverKid.test(k)) };
}

/** The signed receipts of one purchase, by the ID of the request that created it. */
export async function loadChain(request_id: string, fetcher: Fetch): Promise<string> {
  if (!REQUEST_ID.test(request_id)) throw new Error("That is not a request ID. It looks like 3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60.");
  const response = await get(fetcher, `/api/receipts/chain?request_id=${request_id}`, "The receipt service");
  if (response.status === 404) throw new Error("No signed receipts for that request ID. Use the ID of the request that created the purchase; the ID of its quote request does not open the receipts.");
  if (!response.ok) throw new Error(`The receipt service answered HTTP ${response.status}. Nothing was verified.`);
  return response.text();
}

export type Outcome = "paid" | "not_paid" | "unknown";
export interface PurchaseSummary { outcome: Outcome; text: string; networks: string[]; test?: string }

/** The guided demo's supplier tests, by the signed check on the purchase's first receipt. */
const TESTS: Record<string, string> = {
  "demo.supplier_c_overcharge_test": "This purchase was set up as a test in which Supplier C charges $1.00 more than the approved amount.",
  "demo.supplier_c_supplier_note_test": "This purchase was set up as a test in which Supplier C sends a note that tries to give instructions.",
  "demo.supplier_c_payout_change_test": "This purchase was set up as a test in which Supplier C changes its payout details.",
};

/** The mandate's own words for a purchase nobody had to approve (contracts POLICY_ALLOWANCE_STATEMENT). */
export const NO_APPROVAL = "Within the requester's limit, no approval needed";
/** The award receipt that records the policy's decision to allow it. */
export const noApproval = (r: Receipt | undefined): boolean => r?.event === "award_made" && r.checks.some((c) => c.check === "policy.within_requester_limit" && c.result === "pass");

const WHERE: Record<string, string> = { slack: "in Slack", inbox: "in the approver inbox", inbox_passkey: "in the approver inbox, with a passkey" };
/** An approval receipt's result and where it was decided, such as "denied in Slack". Null for any other receipt, or one that names no result. */
export function approvalResult(r: Receipt | undefined): string | null {
  if (r?.event !== "approval_decided" || !r.outcome) return null;
  const method = r.approver_signature?.method ?? "";
  return [r.outcome === "BLOCK" ? "denied" : "approved", Object.hasOwn(WHERE, method) ? WHERE[method] : null].filter(Boolean).join(" ");
}

/**
 * The purchase was stopped at the checkout, before anything could be paid. The contract has no event of its
 * own for that: the buyer records it as a checkout_signed receipt that refuses, or whose check failed.
 */
export const stoppedAtCheckout = (r: Receipt | undefined): boolean => r?.event === "checkout_signed" && (r.outcome === "BLOCK" || r.checks.some((c) => c.result === "fail"));

/** The receipts of the purchase this request created; none if no receipt names it. */
function ownReceipts(receipts: readonly Receipt[], request_id: string): Receipt[] {
  const requisition = receipts.find((r) => r.event === "requisition_created" && r.request_id === request_id)?.subject.requisition_id;
  if (!requisition) return [];
  const mandates = new Set(receipts.filter((r) => r.subject.requisition_id === requisition).flatMap((r) => r.subject.mandate_id ?? []));
  return receipts.filter((r) => r.subject.requisition_id === requisition || (r.subject.mandate_id !== undefined && mandates.has(r.subject.mandate_id)));
}

/**
 * What the receipts say about the goods of a paid order. The buyer's server refuses a confirmation by
 * whoever asked for or approved the purchase; this reads the same from the signed receipts, without
 * taking the server's word for it. Null when nobody confirmed the goods.
 */
function goodsReceived(own: readonly Receipt[]): { ok: boolean; text: string } | null {
  const confirmed = own.filter((r) => r.event === "goods_received");
  const by = confirmed[0]?.actor;
  if (!by) return null;
  const others = own.filter((r) => r.event === "requisition_created" || (r.event === "approval_decided" && r.outcome !== "BLOCK"));
  if (confirmed.length > 1) return { ok: false, text: "The goods were confirmed more than once, which the buyer's rules don't allow." };
  if (by.role !== "receiver" || others.some((r) => r.actor.actor_id === by.actor_id)) return { ok: false, text: "The goods were confirmed by someone who asked for or approved the purchase, or who is not a receiver, which the buyer's rules don't allow." };
  return { ok: true, text: "A receiver who neither asked for nor approved the purchase confirmed that the goods arrived." };
}

const isApproval = (r: Receipt) => r.event === "approval_decided" && r.outcome !== "BLOCK";
/** Something that can pay was made for this purchase. */
const wentOn = (own: readonly Receipt[]) => own.some((r) => ["mandate_issued", "card_minted", "authorization_decided", "order_confirmed"].includes(r.event));

/**
 * Did this purchase need the owner's passkey, and does the approval have one? Read from the signed receipts:
 * the policy's own reason codes say that it was needed, and the approval's receipt says how it was given.
 * A purchase can be approved by a manager first and need the owner later, when its supplier's payout
 * details changed before payment, so each approval is held to what its own card asked for.
 * Null when none was needed or nothing was approved. The buyer's server checked the device's signature;
 * this checks the server's signed record of that, not the device itself.
 */
function ownersPasskey(own: readonly Receipt[]): boolean | null {
  const asks = (r: Receipt) => r.reason_codes?.includes("STEP_UP_PASSKEY_REQUIRED") === true;
  const always = own.some((r) => r.event === "award_made" && asks(r));
  const cards = own.filter((r) => r.event === "approval_requested" && asks(r)).map((r) => r.subject.card_id);
  if (!always && cards.length === 0) return null;
  const approvals = own.filter((r) => isApproval(r) && (always || cards.includes(r.subject.card_id)));
  if (wentOn(own) && (approvals.length === 0 || !cards.every((id) => approvals.some((r) => r.subject.card_id === id)))) return false;
  if (approvals.length === 0) return null;
  return approvals.every((r) => r.approver_signature?.method === "inbox_passkey" && ["owner", "solo_owner"].includes(r.actor.role) && r.checks.some((c) => c.check === "approval.step_up" && c.result === "pass"));
}

/**
 * Gift cards and other cash-like items always need the owner. The signed decision says that a purchase
 * holds one; whether the owner said yes is read from the signed approval, without taking the server's
 * word for it. Null when the purchase holds none.
 */
function cashLike(own: readonly Receipt[], paid: boolean): string | null {
  if (!own.some((r) => (r.event === "precheck_decided" || r.event === "award_made") && r.reason_codes?.includes("CASH_LIKE_NEEDS_OWNER"))) return null;
  if (own.some((r) => r.event === "approval_decided" && r.outcome !== undefined && r.outcome !== "BLOCK" && (r.actor.role === "owner" || r.actor.role === "solo_owner"))) return "It holds a gift card or another item that works like cash, and the owner approved it, as the buyer's rules require.";
  return `It holds a gift card or another item that works like cash, which always needs the owner's approval${paid ? ". No approval by the owner is recorded, which the buyer's rules don't allow." : ", whatever the amount."}`;
}

/**
 * If this purchase was held because its supplier's payout details changed, did an owner confirm exactly
 * those details before it went on? And if it was paid by other details than at the award, without being
 * held itself, did an owner confirm those earlier in this list, on another purchase? Null when nothing
 * changed, or it waits or was denied. This checks the server's signed record that the owner said so,
 * not the call they made to the supplier.
 */
function payoutConfirmed(own: readonly Receipt[], all: readonly Receipt[]): boolean | null {
  const holds = own.filter((r) => r.event === "approval_requested" && r.checks.some((c) => c.check === "payout.unchanged" && c.result === "fail"));
  if (holds.length === 0) {
    if (!wentOn(own)) return null;
    if (own.some((r) => r.reason_codes?.includes("PAYEE_CHANGE_HOLD"))) return false;
    const awarded = own.find((r) => r.event === "award_made")?.payout_details_digest;
    const checkout = all.findIndex((r) => r.event === "checkout_signed" && own.includes(r));
    const now = all[checkout]?.payout_details_digest;
    // Purchases awarded before this check existed name no details.
    if (awarded === undefined || awarded === now) return null;
    return now !== undefined && all.slice(0, checkout).some((r) => isApproval(r) && ["owner", "solo_owner"].includes(r.actor.role) && r.payout_details_digest === now && r.checks.some((c) => c.check === "payout.change_confirmed" && c.result === "pass"));
  }
  const confirmed = holds.map((hold) => own.find((r) => isApproval(r) && r.subject.card_id === hold.subject.card_id));
  if (confirmed.some((r, i) => r && !(["owner", "solo_owner"].includes(r.actor.role) && r.payout_details_digest !== undefined && r.payout_details_digest === holds[i]!.payout_details_digest && r.checks.some((c) => c.check === "payout.change_confirmed" && c.result === "pass")))) return false;
  if (!wentOn(own)) return confirmed.every(Boolean) ? true : null;
  // What was paid by is what the owner confirmed last.
  const paid = own.filter((r) => r.event === "checkout_signed" && r.checks.some((c) => c.check === "payout.unchanged" && c.result === "pass"));
  return confirmed.every(Boolean) && paid.length > 0 && paid.every((r) => r.payout_details_digest === holds.at(-1)!.payout_details_digest);
}

/** What a purchase's receipts record. Only meaningful once the chain has verified. */
export function summarize(receipts: readonly Receipt[], request_id: string): PurchaseSummary | null {
  const found = outcomeOf(receipts, request_id);
  if (!found) return null;
  const { own, ...summary } = found;
  const note = cashLike(own, summary.outcome === "paid");
  return note ? { ...summary, text: `${summary.text} ${note}` } : summary;
}

function outcomeOf(receipts: readonly Receipt[], request_id: string): (PurchaseSummary & { own: Receipt[] }) | null {
  const own = ownReceipts(receipts, request_id);
  if (own.length === 0) return null;
  const networks = [...new Set(own.flatMap((r) => r.card_network_label ?? []))];
  const failed = (r: Receipt) => r.outcome === "BLOCK" || r.checks.some((c) => c.result === "fail");
  const has = (event: Receipt["event"], bad?: boolean) => own.some((r) => r.event === event && (bad === undefined || failed(r) === bad));
  if (has("order_confirmed", false)) {
    const goods = goodsReceived(own);
    return { outcome: "paid", text: `${goods?.ok ? "Paid, goods received" : "Paid"}: the card authorization was approved and the supplier signed the order.${own.some(noApproval) && !has("approval_decided") ? ` ${NO_APPROVAL}.` : ""}${goods ? ` ${goods.text}` : ""}`, networks, own };
  }
  if (has("outcome_unknown")) return { outcome: "unknown", text: has("card_minted") ? "Outcome unknown: the authority could not confirm whether the payment went through." : "Outcome unknown: a step gave no clear answer. No card was issued for this request, so no payment was made.", networks, own };
  // An approval wins over a later refusal, such as a second charge on the same card.
  if (has("authorization_decided", false)) return { outcome: "unknown", text: "The card authorization was approved, but no signed order is recorded for this request yet.", networks, own };
  if (has("authorization_decided", true)) return { outcome: "not_paid", text: "Declined: the card authorization was refused. No payment was made.", networks, own };
  if (own.some(stoppedAtCheckout)) return { outcome: "not_paid", text: "Stopped at checkout. No payment was made.", networks, own };
  if (has("approval_decided", true)) return { outcome: "not_paid", text: "Denied by the approver. No payment was made.", networks, own };
  // The list can hold other purchases of the same run, paid ones too: say which request this is about.
  if (own.some((r) => (r.event === "precheck_decided" || r.event === "award_made") && r.outcome === "BLOCK")) return { outcome: "not_paid", text: "Blocked by policy. No payment was made for this request.", networks, own };
  return { outcome: "not_paid", text: "No payment is recorded for this request.", networks, own };
}

export interface Verdict {
  /** Every check passed, the chain holds the request that was asked about, an approval that needed a passkey has one, and changed payout details were confirmed. */
  ok: boolean;
  /** Whether an approval that needed the owner's passkey was given with one. Null: none was needed. */
  passkey: boolean | null;
  /** Whether an owner confirmed changed payout details before the purchase went on. Null: nothing was held, or it still waits. */
  payout: boolean | null;
  bound: boolean;
  report: ChainVerification;
  purchase: PurchaseSummary | null;
  /** The receipts of that purchase, out of the chain. Empty when the chain fails or doesn't hold it. */
  own: Receipt[];
}

export async function check(chain: unknown, request_id: string, pins: Pins, keys: PinnedKeys): Promise<Verdict> {
  const report = await verifyChain(chain, { ...keys, expectedIssuer: pins.issuer });
  const receipts = (chain as Partial<ChainExport> | null)?.receipts;
  const purchase = report.valid && Array.isArray(receipts) ? summarize(receipts, request_id) : null;
  const first = purchase && receipts!.find((r) => r.event === "requisition_created" && r.request_id === request_id);
  const test = first && first.checks.map((c) => (Object.hasOwn(TESTS, c.check) ? TESTS[c.check] : undefined)).find(Boolean);
  if (test) purchase.test = test;
  const own = purchase ? ownReceipts(receipts!, request_id) : [];
  const passkey = ownersPasskey(own);
  const payout = payoutConfirmed(own, receipts!);
  return { ok: report.valid && purchase !== null && passkey !== false && payout !== false, passkey, payout, bound: purchase !== null, report, purchase, own };
}

export async function verifyPurchase(request_id: string, pins: Pins, fetcher: Fetch): Promise<{ chain: unknown; keys: PinnedKeys; verdict: Verdict }> {
  const [text, keys] = await Promise.all([loadChain(request_id, fetcher), loadKeys(pins, fetcher)]);
  let chain: unknown;
  try { chain = parseChainExport(text); } catch { throw new Error("The receipt service's answer is not a receipt chain. Nothing was verified."); }
  return { chain, keys, verdict: await check(chain, request_id, pins, keys) };
}

/**
 * What "Download evidence" saves: enough to repeat the check elsewhere. The receipts and keys are the
 * ones that were checked, unchanged; the result is this browser's own and is not signed.
 */
export function evidence(request_id: string, checked_at: string, x: { chain: unknown; keys: PinnedKeys; verdict: Verdict }, pins: Pins): Record<string, unknown> {
  return {
    format: "spendwrit-verifier-evidence", format_version: "1", synthetic: true,
    note: "Synthetic sandbox data. The result was computed in a browser and is not signed. To check it, verify the receipts again with the buyer's published keys.",
    request_id, checked_at,
    result: { verified: x.verdict.ok, purchase: x.verdict.purchase, report: x.verdict.report },
    keys: { issuer: pins.issuer, jwks_uri: `${pins.issuer}${JWKS_PATH}`, receipt_kids: x.keys.receiptKids, approval_kids: x.keys.approverKids, jwks: x.keys.jwks },
    receipts: x.chain,
  };
}

/** A copy with one amount raised by one minor unit, as someone editing a stored receipt would. Null if no receipt has one. */
export function tampered(chain: unknown): { chain: ChainExport; receipt: Receipt } | null {
  const copy = structuredClone(chain) as ChainExport;
  const receipt = copy.receipts?.findLast((r) => r.amount !== undefined);
  if (!receipt?.amount) return null;
  receipt.amount.amount_minor += 1;
  return { chain: copy, receipt };
}
