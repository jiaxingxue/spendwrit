// Purchase status (design §3 Observable row): how far each purchase made in this tab has got, read from
// GET /api/requests/{id}/status, with its items, quotes and latest receipt from .../purchase. Only the authority's own state "paid" (or later) is shown as a
// success; every other state says that nothing has been paid, or that it is not known.
//
// The IDs come from watching this page's own two writes go out. The request that created the
// purchase opens its receipts in the Verifier; the quote request carries its progress afterwards.
/* global document, window, fetch, sessionStorage, setTimeout, clearTimeout, URL */
import { clock, el, money, readStatus } from "./dom.js";
import { DEMO_TEST_HEADER, DEMO_TESTS } from "./demo-test.js";
import { goodsControl } from "./goods.js";
import { chosenQuote, CODES_LABEL, codeList, day, itemsText, quotesTable, readPurchase, reasonsList, sanctionsNote } from "./quotes.js";
import { decisionOf, explain } from "./reasons.js";

const SAVED = "spendwrit.purchases";
const KEEP = 5;
const FAST_MS = 3000;
const SLOW_MS = 15_000;
const FAST_FOR = 40;
const NOT_STARTED_MS = 120_000;
/** How long a paid purchase is still read, for its QuickBooks entry to show. Where QuickBooks is off, nothing more comes. */
const BOOKING_MS = 60_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const STEPS = ["Requested", "Quotes", "Award", "Approval", "Checkout", "Paid"];
const NOT_PAID = "No payment has been made.";
/** state: [title, sentence, tone, step reached (null: it stopped), final]. */
const STATES = {
  received: ["Request received", NOT_PAID, "waiting", 0],
  prechecked: ["Request created", `Next, ask suppliers for quotes. ${NOT_PAID}`, "waiting", 0],
  quotes_requested: ["Waiting for supplier quotes", NOT_PAID, "waiting", 1],
  quotes_received: ["Quotes received", NOT_PAID, "waiting", 1],
  awarded: ["Supplier chosen", NOT_PAID, "waiting", 2],
  pending_approval: ["Waiting for approval", NOT_PAID, "waiting", 3],
  approved: ["Approved", `The checkout has not started. ${NOT_PAID}`, "waiting", 3],
  checkout_pending: ["Checkout pending", "The authority is checking out with the supplier. The payment is not confirmed yet.", "waiting", 4],
  paid: ["Paid", "The card authorization was approved and the supplier confirmed the order.", "good", 5, true],
  goods_received: ["Paid, goods received", "The order was paid, and the receiver confirmed that the goods arrived.", "good", 5, true],
  declined: ["Declined", "The purchase was stopped at checkout. No payment was made.", "bad", null, true],
  denied: ["Denied", "The approver turned this down. No payment was made.", "bad", null, true],
  blocked: ["Blocked by policy", "No payment was made.", "bad", null, true],
  frozen: ["Frozen", "The kill switch is on, so nothing can be bought. No payment was made.", "bad", null],
  outcome_unknown: ["Outcome unknown", "The authority could not confirm what happened. It will not try again. Do not treat this as paid.", "warn", null],
  not_found: ["No record yet", "The authority has no record of this request. If it was just sent, it may still arrive. Do not treat this as paid.", "warn", null],
};

/** Said wherever a purchase went ahead with nobody's approval, in the mandate's own words. */
export const NO_APPROVAL = "Within the requester's limit, no approval needed";
/** Did the policy allow this award without an approval? Before the award it is only a forecast, and a stopped one may have been refused by the same rules. */
export const withinLimit = (status) => status?.outcome === "APPROVE_WITHIN_LIMIT" && ["awarded", "checkout_pending", "paid", "goods_received"].includes(status.state);
/** Who has to decide. Nobody is a "reviewer" here: the owner does the reviews. */
const WAITS_FOR = { manager: "Waiting for manager approval", owner: "Waiting for owner approval", reviewer: "Waiting for the owner's review" };

/** Is this purchase waiting for the owner? The owner does the reviews too. */
export const waitsForOwner = (status) => status?.state === "pending_approval" && ["owner", "reviewer"].includes(status.next);
/** Whom to switch to for a purchase that waits for an approval this persona can't give, or null. The owner may approve in the manager's place. */
export function switchTo(status, role) {
  if (status?.state !== "pending_approval" || !Object.hasOwn(WAITS_FOR, status.next) || role === null || ["owner", "solo_owner"].includes(role)) return null;
  if (waitsForOwner(status)) return "owner";
  return role === "manager" ? null : "manager";
}

/** Nothing more to wait for: the end of the purchase, and for a paid one also its entry in the books, for a short while. */
export function settled(s) {
  const status = s?.status ?? null;
  const booking = ["paid", "goods_received"].includes(status?.state) && !s.summary?.ledger_receipt_id && Date.now() - Date.parse(status.updated_at) < BOOKING_MS;
  return describe(status).final && !booking;
}

/** How to show one status answer (null: it could not be read). */
export function describe(status) {
  if (!status) return { title: "Status not available", text: "The status could not be read just now. This does not say whether anything was paid.", tone: "warn", step: null, final: false };
  if (status.state === "denied" && status.reason_codes?.includes("APPROVAL_EXPIRED")) return { title: "Approval expired", text: "Nobody decided in time. No payment was made.", tone: "bad", step: null, final: true };
  // Nobody has to approve it, so the checkout starts by itself, at the latest when this status is read.
  // One that still has not begun may never: an award from before a demo reset, for example.
  if (status.state === "awarded" && withinLimit(status) && Date.now() - Date.parse(status.updated_at) > NOT_STARTED_MS) return { title: "Supplier chosen, not paid", text: "The checkout has not started, so nothing was ordered. No payment was made.", tone: "warn", step: 2, final: false };
  if (status.state === "awarded" && withinLimit(status)) return { title: "Supplier chosen", text: `The checkout starts on its own. ${NOT_PAID}`, tone: "waiting", step: 2, final: false };
  const known = Object.hasOwn(STATES, status.state) ? STATES[status.state] : ["Status not recognised", "Do not treat this as paid.", "warn", null];
  const [title, text, tone, step, final = false] = known;
  return { title: status.state === "pending_approval" && Object.hasOwn(WAITS_FOR, status.next) ? WAITS_FOR[status.next] : title, text, tone, step, final };
}

const AFTER_APPROVAL = ["approved", "checkout_pending", "paid", "goods_received", "declined"];
/** What the authority's answer says about the approval: "approved", "denied", "expired", or null while open or when none was needed. `waited`: this page saw it wait for one. */
function decisionIn(status, waited) {
  if (status.state === "denied") return status.reason_codes?.includes("APPROVAL_EXPIRED") ? "expired" : "denied";
  const needed = waited || /^(?:NEEDS_|ESCALATE_REVIEW$)/.test(status.outcome ?? "");
  return needed && (AFTER_APPROVAL.includes(status.state) || (waited && status.state === "outcome_unknown")) ? "approved" : null;
}

/** The key of the activity row for one approval decision. The inbox uses it too, so a decision never gets two rows. */
export const decisionKey = (request_id) => `decision-${request_id}`;

/**
 * Activity rows for what happened to a purchase since this page last read it, wherever it was decided.
 * `told` keeps what was already said. For a purchase from before
 * this page load the first answer is history, so it only fills `told`; one created since starts with `told.read` true.
 */
export function news(told, status, { id, total } = {}) {
  const first = told.read !== true;
  told.read = true;
  if (status.state === "pending_approval") told.waited = true;
  const decision = decisionIn(status, told.waited === true);
  const paid = status.state === "paid" || status.state === "goods_received";
  const at = Math.min(Date.parse(status.updated_at) || Infinity, Date.now());
  const amount = total ? ` ${money(total)}` : "";
  const rows = [];
  if (decision && !told.decision) {
    rows.push(decision === "expired"
      ? { key: decisionKey(id), at, who: "Authority", what: "Closed the approval: nobody decided in time", result: "Expired", tone: "warn" }
      : { key: decisionKey(id), at, who: "Approver", what: "Decided on the purchase", result: decision === "approved" ? `Approved${amount}` : "Denied", tone: decision === "approved" ? "good" : "warn" });
  }
  if (paid && !told.paid) rows.push({ key: `paid-${id}`, at, who: "Authority", what: "Finished the checkout", result: `Paid${amount}`, tone: "good" });
  const received = status.state === "goods_received";
  if (received && !told.received) rows.push({ key: `goods-${id}`, at, who: "Receiver", what: "Confirmed that the goods arrived", result: "Goods received", tone: "good" });
  told.received ||= received;
  told.decision ??= decision;
  told.paid ||= paid;
  return first ? [] : rows;
}

/** The purchase write a page request is, or null: { kind: "create" | "quotes", request_id, requisition_id }. */
export function purchaseWrite(input, init, origin) {
  if (typeof input !== "string" || String(init?.method).toUpperCase() !== "POST") return null;
  let url;
  try { url = new URL(input, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  const quotes = /^\/api\/requisitions\/([^/]+)\/quote-requests$/.exec(url.pathname);
  if (!quotes && url.pathname !== "/api/requisitions") return null;
  const request_id = init.headers?.["idempotency-key"];
  if (!UUID_V4.test(request_id ?? "")) return null;
  const test = quotes ? undefined : init.headers[DEMO_TEST_HEADER];
  return { kind: quotes ? "quotes" : "create", request_id, requisition_id: quotes ? decodeURIComponent(quotes[1]) : null, ...(Object.hasOwn(DEMO_TESTS, test ?? "") ? { test } : {}) };
}

/**
 * Tell `onWrite` about each purchase write the page sends: the write, then its HTTP status (0 when no
 * answer came) and body. The request and the response pass through untouched.
 */
export function watchWrites(win, onWrite) {
  const send = win.fetch;
  win.fetch = async (input, init) => {
    const write = purchaseWrite(input, init, win.location.origin);
    if (!write) return send(input, init);
    try {
      const response = await send(input, init);
      void response.clone().json().catch(() => null).then((body) => onWrite(write, response.status, body));
      return response;
    } catch (error) {
      onWrite(write, 0, null);
      throw error;
    }
  };
}

/** The purchases after one write: newest first. A refused write (4xx) changed nothing. */
export function record(purchases, write, status, body) {
  if (status >= 400 && status < 500) return purchases;
  const requisition_id = write.requisition_id ?? body?.requisition_id ?? null;
  const at = purchases.findIndex((p) => (requisition_id !== null && p.requisition_id === requisition_id) || (write.kind === "create" && p.create_id === write.request_id));
  const old = at >= 0 ? purchases[at] : { create_id: null, quote_id: null };
  const next = { ...old, requisition_id, [write.kind === "create" ? "create_id" : "quote_id"]: write.request_id, ...(write.test ? { test: write.test } : {}) };
  return [next, ...purchases.filter((_, i) => i !== at)].slice(0, KEEP);
}

/** The Verifier's address with a purchase's receipts filled in. A fragment is never sent to a server. */
export function verifierLink(base, create_id) {
  const url = new URL(base);
  url.hash = `request_id=${create_id}`;
  return url.href;
}

/** What is being bought, from whom and for how much: the first thing to read after the state. */
function headline(summary) {
  if (!summary) return null;
  const chosen = chosenQuote(summary);
  return [
    el("p", { class: "purchase-what", "data-testid": "purchase-what" }, el("strong", {}, itemsText(summary.items)),
      ...(chosen?.total ? [" from ", el("bdi", {}, chosen.supplier.name), " for ", el("strong", {}, money(chosen.total))] : [`, up to ${money(summary.budget_cap)}`])),
    el("p", { class: "note" }, `Needed by ${day(summary.need_by)}.${chosen?.delivery_by ? ` The supplier delivers by ${day(chosen.delivery_by)}.` : ""}`),
  ];
}

/** Codes and IDs, closed until someone wants them. */
function details(p, status, summary, open) {
  const ids = [["Purchase", p.requisition_id], ["Request ID", p.create_id], ["Quote request ID", p.quote_id], ["Latest receipt", summary?.newest_receipt?.receipt_id], ["Outside check version", summary?.outside_check_version]].filter(([, v]) => v);
  const codes = status?.reason_codes ?? [];
  return el("details", { class: "purchase-details", "data-testid": "purchase-details", ...(open ? { open: "" } : {}) }, el("summary", {}, "Details"),
    el("dl", { class: "card-facts" },
      ...ids.map(([n, v]) => el("div", {}, el("dt", {}, n), el("dd", {}, el("code", {}, v)))),
      codes.length ? el("div", {}, el("dt", {}, CODES_LABEL), el("dd", {}, codeList(codes, "purchase-codes"))) : null));
}

/**
 * Wire the panel. `onNews` gets an activity row for each approval, denial, payment and goods confirmation this page sees happen.
 * `onOwnerWaits` gets true while a purchase in this tab waits for the owner, which the manager's inbox doesn't list.
 * `onChange` is called after every redraw, for whoever shows something about `latest()`.
 * Returns { setPersona(view), refresh(), latest(), focus() }, or null when the page has none.
 */
export function mountPurchases({ doc = document, win = window, api = (...a) => fetch(...a), storage = sessionStorage, onNews = () => {}, onOwnerWaits = () => {}, onChange = () => {} } = {}) {
  const root = doc.querySelector('[data-testid="purchase-status"]');
  if (!root) return null;
  const list = root.querySelector('[data-testid="purchase-list"]');
  const empty = root.querySelector('[data-testid="purchase-empty"]');
  const checked = root.querySelector('[data-testid="purchase-checked"]');
  // The guided demo's and the activity list's links follow the newest purchase.
  const verifiers = [...doc.querySelectorAll('[data-testid="guided-demo-verifier"], [data-testid="activity-verifier"]')];
  const verifierHome = verifiers[0]?.href;
  let run = null;
  let role = null;
  let purchases = [];
  let timer = null;
  let polls = 0;
  let reading = 0;
  const created = new Set(); // request IDs of the purchases created since this page loaded, which its chat knows
  const told = new Map(); // purchase key → what the activity list was told about it
  const seen = new Map(); // purchase key → { status, summary, stale (its last read failed), item, drawn }
  const key = (p) => p.requisition_id ?? p.create_id ?? p.quote_id;

  try {
    const saved = JSON.parse(storage.getItem(SAVED) ?? "null");
    if (Array.isArray(saved?.purchases)) ({ run, purchases } = saved);
  } catch { /* nothing saved */ }
  const save = () => { try { storage.setItem(SAVED, JSON.stringify({ run, purchases })); } catch { /* storage blocked */ } };

  function draw() {
    onOwnerWaits(purchases.some((p) => waitsForOwner(seen.get(key(p))?.status)));
    empty.hidden = purchases.length > 0;
    for (const p of purchases) {
      const s = seen.get(key(p)) ?? { status: undefined, item: el("li", { class: "purchase", "data-testid": "purchase" }), drawn: "" };
      seen.set(key(p), s);
      // Paid, and its goods are not confirmed yet. The same control stays through every redraw.
      const waits = s.status?.state === "paid" && !!p.requisition_id;
      if (waits) s.goods ??= goodsControl({ requisition_id: p.requisition_id, api, onConfirmed: () => void refresh() });
      s.goods?.setRole(role);
      const who = switchTo(s.status, role);
      const drawn = JSON.stringify([p, s.status, s.summary, who]);
      if (s.drawn === drawn) continue; // unchanged: say nothing again to a screen reader
      const focused = doc.activeElement;
      s.drawn = drawn;
      const view = s.status === undefined ? { title: "Reading the status…", text: "", tone: "waiting", step: null } : describe(s.status);
      const now = s.status ?? null;
      const summary = s.summary ?? null;
      const { next } = explain(now?.reason_codes);
      const decided = decisionOf(now?.reason_codes);
      const open = s.item.querySelector("details")?.open === true;
      s.item.dataset.tone = view.tone;
      s.item.dataset.state = now?.state ?? "unread";
      s.item.replaceChildren(...[
        el("p", { class: "purchase-title" }, el("strong", { "data-testid": "purchase-state" }, view.title), now?.network ? el("span", { class: "tag", "data-testid": "purchase-network" }, now.network) : null),
        Object.hasOwn(DEMO_TESTS, p.test ?? "") ? el("p", { class: "note", "data-testid": "purchase-test" }, el("strong", {}, DEMO_TESTS[p.test].label)) : null,
        ...(headline(summary) ?? []),
        el("p", { "data-testid": "purchase-text" }, view.text),
        who ? el("p", { "data-testid": "purchase-switch" }, "To decide it, switch to the ", el("strong", {}, who), " under “Acting as” at the top of the page.") : null,
        withinLimit(now) ? el("p", { "data-testid": "purchase-no-approval" }, `${NO_APPROVAL}.`) : null,
        summary?.ledger_receipt_id ? el("p", { "data-testid": "purchase-ledger" }, "Entered in the QuickBooks sandbox company as a purchase order and a bill.") : null,
        waits ? s.goods.node : null,
        view.step === null ? null : el("ol", { class: "purchase-steps", "aria-label": "Progress" }, ...STEPS.map((name, i) => el("li", { "data-step": i < view.step || view.tone === "good" ? "done" : i === view.step ? "current" : "later", ...(i === view.step ? { "aria-current": "step" } : {}) }, name === "Approval" && withinLimit(now) ? "No approval needed" : name))),
        quotesTable(summary, decided),
        reasonsList(now?.reason_codes, "purchase-reasons"),
        sanctionsNote(summary, decided),
        next && view.tone !== "good" ? el("p", { "data-testid": "purchase-next" }, el("strong", {}, "What you can do: "), next) : null,
        p.create_id && verifierHome && now?.known ? el("p", {}, el("a", { "data-testid": "purchase-verifier", href: verifierLink(verifierHome, p.create_id), target: "_blank", rel: "noopener noreferrer" }, "Check its receipts in the Verifier")) : null,
        details(p, now, summary, open),
      ].filter(Boolean));
      if (focused && focused !== doc.activeElement && s.goods?.node.contains(focused)) {
        if (waits) focused.focus();
        else root.querySelector("h2")?.focus({ preventScroll: true }); // confirmed: the control is gone
      }
    }
    for (const [k, s] of seen) if (!purchases.some((p) => key(p) === k)) { s.item.remove(); seen.delete(k); }
    const items = purchases.map((p) => seen.get(key(p)).item);
    if (items.some((item, i) => list.children[i] !== item)) list.replaceChildren(...items);
    for (const link of verifiers) link.href = purchases[0]?.create_id ? verifierLink(verifierHome, purchases[0].create_id) : verifierHome;
    onChange();
  }

  /** Say when the list was last read, and never call a failed read up to date. */
  function sayChecked(failed) {
    if (!checked) return;
    checked.hidden = purchases.length === 0;
    const at = clock();
    checked.dataset.tone = failed ? "warn" : "plain";
    checked.textContent = failed ? `Could not read every status at ${at}. Select Refresh to try again.` : `Up to date, checked ${at}.`;
  }

  /** `every`: also read purchases that have reached their end, as Refresh does. */
  async function read(every = false) {
    clearTimeout(timer);
    const mine = ++reading;
    if (run === null) { draw(); sayChecked(true); return; }
    if (!doc.hidden) {
      polls += 1;
      let failed = false;
      await Promise.all(purchases.map(async (p) => {
        const before = seen.get(key(p));
        const of = p.quote_id ?? p.create_id;
        if (!every && before?.status && before.summary && !before.stale && settled(before) && before.of === of) return;
        // The status first: reading it can move the purchase on, and the summary should show that.
        const status = await readStatus(api, of);
        const summary = status?.known ? await readPurchase(api, of) : null;
        if (mine !== reading) return;
        // A status that could not be read is a failed check. One summary that could not be read keeps the last one.
        const stale = !status || (status.known && !summary);
        if (stale) failed = true;
        if (status?.requisition_id && !p.requisition_id) { seen.delete(key(p)); p.requisition_id = status.requisition_id; save(); }
        seen.set(key(p), { item: el("li", { class: "purchase", "data-testid": "purchase" }), drawn: "", ...seen.get(key(p)), status, summary: summary ?? before?.summary ?? null, of, stale });
        if (status?.known) {
          const k = key(p);
          if (!told.has(k)) told.set(k, { read: created.has(p.create_id) });
          for (const row of news(told.get(k), status, { id: of, total: chosenQuote(summary ?? before?.summary)?.total })) onNews(row);
        }
      }));
      if (mine !== reading) return;
      draw();
      sayChecked(failed);
    }
    if (purchases.some((p) => seen.get(key(p))?.stale || !settled(seen.get(key(p))))) timer = setTimeout(() => void read(), polls < FAST_FOR ? FAST_MS : SLOW_MS);
  }
  const refresh = () => { polls = 0; return read(true); };

  watchWrites(win, (write, status, body) => {
    const next = record(purchases, write, status, body);
    if (next === purchases) return;
    if (write.kind === "create") created.add(write.request_id);
    purchases = next;
    save();
    draw();
    void refresh();
  });
  root.querySelector('[data-testid="purchase-refresh"]')?.addEventListener("click", () => {
    // Announced after a press only, not after every quiet check.
    checked?.setAttribute("role", "status");
    if (checked) checked.textContent = "Checking…";
    void refresh().finally(() => setTimeout(() => checked?.removeAttribute("role"), 1000));
  });
  draw();
  return {
    refresh,
    /** The newest purchase, or the newest of one supplier test, for the guided demo: { quoted, state (null: not read), inChat, test, summary }, or null when there is none. */
    latest(test) {
      const p = test ? purchases.find((one) => one.test === test) : purchases[0];
      const s = p && seen.get(key(p));
      return p ? { quoted: !!p.quote_id, state: (s?.stale ? null : s?.status?.state) ?? null, inChat: created.has(p.create_id), test: p.test ?? null, summary: s?.summary ?? null } : null;
    },
    setPersona(view) {
      if (!view) { role = null; draw(); return undefined; }
      // Another sandbox run can't be read with this session, and its purchases are gone after a reset.
      if (run !== null && run !== view.demo_run) purchases = [];
      run = view.demo_run;
      role = view.role;
      save();
      return refresh();
    },
    focus() { const h = root.querySelector("h2"); h?.scrollIntoView({ block: "start" }); h?.focus(); },
  };
}
