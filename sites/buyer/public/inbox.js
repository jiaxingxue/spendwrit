// Approver inbox (design §2.3, §4 separation of duties): the cards the signed-in manager or owner may
// decide. A card shows the fields the supplier signed and the policy result in words, then the other
// quotes and the date needed as the authority recorded them (display only); the agent's note is
// collapsed and labelled. Hashes, keys and codes are under Details. The authority decides who may approve; what is disabled here only saves
// a refused click.
//
// One press sends one decision, under the request ID shown before it is sent, with the decision
// digest the card was built from. If no clear answer comes back, the page reads what happened to
// that request ID. It never sends a decision again by itself.
//
// Some approvals also need the owner's passkey (passkey.js): the device answers a question made for this
// card alone, and the answer goes with the decision.
//
// If the supplier's payout details changed, the owner also has to say that they checked the change with
// the supplier another way. The page can't check that; the authority records who said it.
/* global document, fetch, crypto, setInterval, setTimeout */
import { el, money, readStatus, requestJson, when } from "./dom.js";
import { chosenQuote, CODES_LABEL, codeList, day, quotesTable, readPurchase, reasonsList, sanctionsNote } from "./quotes.js";
import { answer as answerWithPasskey, askAbout, askToRegister, passkeyProblem, passkeysWork, register } from "./passkey.js";
import { outcomeText, personText } from "./reasons.js";

export const NOTE_LABEL = "agent's note, not verified";
const APPROVERS = ["manager", "owner", "solo_owner"];
const REFRESH_MS = 15_000;
/** A decision with no answer may still be on its way for this long; until then "no record" proves nothing. */
const STILL_ARRIVING_MS = 60_000;
const STATUS = { pending: "Waiting for a decision", approved: "Approved", denied: "Denied", expired: "Expired" };

const isMoney = (m) => Number.isSafeInteger(m?.amount_minor) && m.amount_minor >= 0 && /^[A-Z]{3}$/.test(m?.currency ?? "");

/** True when a card has every field an approver must see. A card that does not is never offered for approval. */
export function readable(card) {
  const s = card?.signed_fields;
  const g = card?.gate;
  return [card?.card_id, card?.expires_at, s?.payee?.name, s?.payee?.merchant_id, s?.payee?.origin, s?.quote_hash, s?.signer_kid, g?.outcome, g?.requester_id, g?.decision_digest].every((v) => typeof v === "string" && v !== "")
    && isMoney(s.amount) && Array.isArray(s.lines) && s.lines.length > 0 && s.lines.every((l) => typeof l?.title === "string" && typeof l.sku === "string" && Number.isSafeInteger(l.quantity) && isMoney(l.unit_amount))
    && Array.isArray(g.reason_codes) && card.synthetic === true
    && (card.payout_change === undefined || [card.payout_change?.before, card.payout_change?.now].every((v) => typeof v === "string" && v !== ""));
}

/** Why this persona should not press Approve or Deny here, or null. The authority checks again. */
export function whyNot(card, persona, decision) {
  if (card.gate.requester_id === persona?.actor_id && persona.role !== "solo_owner") return "You asked for this purchase, so someone else has to decide it.";
  if (decision === "approve" && card.gate.step_up_required && persona?.role !== "owner") return persona?.role === "solo_owner"
    ? "Approving your own purchase needs a waiting time as well as a passkey, which this sandbox does not offer. You can still deny it."
    : "This purchase needs the owner, with a passkey. Switch to the owner under “Acting as” at the top of the page to approve it.";
  if (decision === "approve" && card.gate.reason_codes?.includes("PAYEE_CHANGE_HOLD") && !card.payout_change) return "The supplier's payout details changed, and this card doesn't show the new ones, so the change can't be confirmed here. You can still deny it.";
  return null;
}

/**
 * Send one decision, once. `step_up` is the passkey's answer, when the card needs one, and
 * `payout_change_confirmed` the owner's word that they checked a payout change.
 * :return: { kind: "decided", state } | { kind: "refused", reason_code, reason } | { kind: "unknown" }
 */
export async function decide(api, card, decision, request_id, timeoutMs, step_up, payout_change_confirmed = false) {
  let answer;
  try {
    answer = await requestJson(api, `/api/approvals/${encodeURIComponent(card.card_id)}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": request_id },
      body: JSON.stringify({ decision, decision_digest: card.gate.decision_digest, ...(step_up ? { step_up } : {}), ...(payout_change_confirmed ? { payout_change_confirmed } : {}) }),
    }, timeoutMs);
  } catch {
    return { kind: "unknown" };
  }
  const { status, body } = answer;
  if (status >= 400 && status < 500) return { kind: "refused", reason_code: body?.reason_code ?? null, reason: body?.detail ?? body?.title ?? `The authority answered HTTP ${status}.` };
  const state = decision === "approve" ? "approved" : "denied";
  return (status === 200 || status === 201) && body?.request_id === request_id && body.state === state ? { kind: "decided", state } : { kind: "unknown" };
}

/** What happened to a decision that got no clear answer: decided, not received, or still unknown. */
export async function settle(api, request_id, timeoutMs) {
  const status = await readStatus(api, request_id, timeoutMs);
  if (status?.known === false) return { kind: "not_received" };
  return status?.known === true && ["approved", "denied"].includes(status.state) ? { kind: "decided", state: status.state } : { kind: "unknown" };
}

const field = (name, ...value) => el("div", {}, el("dt", {}, name), el("dd", {}, ...value));
/** Text a supplier wrote, isolated so that its direction marks can't rearrange what is around it. */
const theirs = (text) => el("bdi", {}, text);

/** The date needed next to the chosen supplier's date, and whether it is in time. */
function dates(purchase) {
  const delivery = chosenQuote(purchase)?.delivery_by;
  const late = delivery && delivery > purchase.need_by;
  return [
    field("Needed by", el("span", { "data-testid": "approval-need-by" }, day(purchase.need_by))),
    delivery ? field("Delivery by", el("span", { "data-testid": "approval-delivery", ...(late ? { "data-tone": "bad" } : {}) }, day(delivery), late ? " (later than needed)" : "")) : null,
  ];
}

/** What the supplier's payout details were, and what they are now. */
function payoutChange({ before, now, test }, decided) {
  return el("div", { class: "card-confirm", "data-testid": "approval-payout-change" },
    el("p", {}, el("strong", {}, "The supplier's payout details changed.")),
    el("dl", { class: "card-facts" },
      field("Before", el("code", { "data-testid": "approval-payout-before" }, before)),
      field("Now", el("code", { "data-testid": "approval-payout-now" }, now))),
    el("p", {}, decided === "approved" ? "The owner confirmed that they checked this change with the supplier another way." : decided ? "This change was not confirmed." : "Someone may be posing as the supplier. Ask the supplier another way, such as a phone number you already had. Don't use contact details from the quote."),
    el("p", { class: "note" }, "These are synthetic references, not bank accounts.", test ? " You asked for this change as a test, so it counts for this purchase only." : ""));
}

/** The card's facts: signed fields first, then why it is here, then the other quotes. `purchase` may be null. */
function facts(card, purchase) {
  const s = card.signed_fields;
  const g = card.gate;
  const decided = card.status === "pending" ? null : card.status;
  return [
    el("p", { class: "card-amount" }, el("strong", { "data-testid": "approval-amount" }, money(s.amount)), " to ", el("span", { "data-testid": "approval-payee" }, theirs(s.payee.name))),
    el("div", { class: "card-table" }, el("table", { "data-testid": "approval-lines" },
      el("caption", {}, "Signed by the supplier"),
      el("thead", {}, el("tr", {}, ...["Item", "Quantity", "Each"].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, ...s.lines.map((l) => el("tr", {}, el("td", {}, theirs(l.title)), el("td", {}, String(l.quantity)), el("td", {}, money(l.unit_amount))))))),
    el("dl", { class: "card-facts" },
      ...(purchase ? dates(purchase) : []),
      field("Policy result", el("span", { "data-testid": "approval-outcome" }, outcomeText(g.outcome))),
      field("Why", reasonsList(g.reason_codes, "approval-reasons", decided) ?? "No reason was recorded."),
      field("Requested by", el("span", { "data-testid": "approval-requester" }, personText(g.requester_id))),
      decided ? null : field("Decide before", when(card.expires_at))),
    ...(card.payout_change ? [payoutChange(card.payout_change, decided)] : []),
    sanctionsNote(purchase, decided),
    ...(purchase ? [quotesTable(purchase, decided), el("p", { class: "note", "data-testid": "approval-scope" }, decided ? "The date needed and the other quotes are background. The decision was only about the supplier, items and amount that the supplier signed." : "The date needed and the other quotes are background. You approve only the supplier, items and amount that the supplier signed.")] : [el("p", { class: "note", "data-testid": "approval-no-quotes" }, `The other quotes and the date needed could not be loaded. Select Refresh to try again${decided ? "" : " before you decide"}.`)]),
    el("details", { class: "card-note", "data-testid": "approval-note" }, el("summary", {}, NOTE_LABEL), el("p", {}, theirs(String(card.agent_note?.text ?? "") || "The agent left no note."))),
    el("details", { class: "card-note", "data-testid": "approval-details" }, el("summary", {}, "Details"),
      el("dl", { class: "card-facts" },
        field("Requester ID", g.requester_id),
        field("Payee ID", s.payee.merchant_id, el("br"), s.payee.origin),
        field("Item codes", ...s.lines.flatMap((l, i) => [...(i ? [el("br")] : []), theirs(l.sku)])),
        field("Quote hash", el("code", { "data-testid": "approval-quote-hash" }, s.quote_hash)),
        field("Signing key", el("code", {}, s.signer_kid)),
        field(CODES_LABEL, codeList(g.reason_codes, "approval-codes")),
        purchase?.outside_check_version ? field("Outside check version", el("code", { "data-testid": "approval-check-version" }, purchase.outside_check_version)) : null)),
  ];
}

/**
 * Wire the inbox. Returns { setPersona(view), refresh(), focus(), ownerWaits(yes) }, or null when the page has none.
 *
 * :param onDecided: Called with the state and the purchase's request ID after a decision is known, so the purchase status can catch up.
 */
export function mountInbox({ doc = document, api = (...a) => fetch(...a), newId = () => crypto.randomUUID(), timeoutMs = 30_000, onDecided = () => {}, passkeys = { works: passkeysWork, askAbout, askToRegister, register, answer: answerWithPasskey } } = {}) {
  const root = doc.querySelector('[data-testid="approver-inbox"]');
  if (!root) return null;
  const list = root.querySelector('[data-testid="inbox-cards"]');
  const line = root.querySelector('[data-testid="inbox-status"]');
  const filter = root.querySelector('[data-testid="inbox-filter"]');
  const reload = root.querySelector('[data-testid="inbox-refresh"]');
  let persona = null;
  let run = null;
  let latest = 0;
  const busy = new Set(); // cards being confirmed or sent: a quiet refresh waits for them
  const sent = new Map(); // card → its item, while a sent decision has no known result: kept through every redraw
  let drawn = "";
  let caption = { text: "" }; // the line above the cards; `count` is set while it is about the waiting ones
  let decided = null; // the last decision made here, said to who made it until the next one or a new waiting purchase: its card leaves the waiting list
  let waiting = new Set(); // the cards last listed as waiting
  let ownerWaiting = false; // a purchase of this tab waits for the owner, and the manager's list leaves it out

  function cardItem(card, purchase) {
    if (!readable(card)) return el("li", { class: "approval-card", "data-testid": "approval-card-unreadable" }, "This card is missing details an approver needs, so it can't be decided here.");
    const heading = `approval-${card.card_id}`;
    const result = el("div", { role: "status", "data-testid": "approval-result" });
    const actions = el("div", { class: "card-actions" });
    let about = facts(card, purchase).filter(Boolean);
    const item = el("li", { class: "approval-card", "data-testid": "approval-card", "data-status": card.status, "aria-labelledby": heading },
      el("h3", { id: heading }, STATUS[card.status] ?? card.status), ...about, actions, result);
    if (card.status !== "pending") return item;

    const say = (tone, ...text) => { result.dataset.tone = tone; result.replaceChildren(el("p", {}, ...text)); };
    const decider = persona?.actor_id;
    const finish = (state) => {
      item.dataset.status = state;
      item.querySelector("h3").textContent = STATUS[state];
      for (const node of about) node.remove();
      about = facts({ ...card, status: state }, purchase).filter(Boolean);
      actions.before(...about);
      actions.replaceChildren();
      say(state === "approved" ? "good" : "plain", state === "approved" ? "Approved. The authority now does the checkout; follow it under Purchase status." : "Denied. Nothing will be bought.");
      decided = { state, by: decider, amount: money(card.signed_fields.amount), payee: card.signed_fields.payee.name, waiting: new Set([...waiting, card.card_id]) };
      onDecided(state, card.request_id);
    };

    // Asking what happened changes nothing, so it may be repeated; the decision itself may not.
    const check = async (request_id, sent_at) => {
      actions.replaceChildren();
      say("warn", "No clear answer came back. Checking what happened to request ", el("code", {}, request_id), "…");
      const now = await settle(api, request_id, timeoutMs);
      const lost = now.kind === "not_received" && Date.now() - sent_at > STILL_ARRIVING_MS;
      if (now.kind === "decided" || lost) { busy.delete(card.card_id); sent.delete(card.card_id); }
      if (now.kind === "decided") { finish(now.state); return; }
      if (lost) {
        choices();
        say("warn", "The authority did not receive that decision, so this card is still open. You can decide again.");
        return;
      }
      const again = el("button", { type: "button", "data-testid": "approval-check-status" }, "Check status");
      again.addEventListener("click", () => void check(request_id, sent_at));
      actions.replaceChildren(again);
      say("warn", now.kind === "not_received" ? "Outcome unknown. The authority has no record of the decision yet, but it may still arrive. It was not sent again; check again in a minute. Request " : "Outcome unknown. The decision was not sent again. Request ", el("code", {}, request_id), ".");
    };

    /**
     * The passkey step of an approval, inside the confirmation. `ready(question)` is called when a registered
     * device can answer, and `ready(null)` while another one is set up. Questions are read before a button is offered, so that the browser's own window
     * opens straight from the press. `line` stays in the page throughout, so that screen readers announce what it says.
     */
    const passkeyStep = async ({ box, line, back }, ready, problem = "") => {
      const note = (text, tone = "plain") => { line.dataset.tone = tone; line.textContent = text; };
      if (!passkeys.works()) { await new Promise((resolve) => setTimeout(resolve, 0)); note("This browser can't use passkeys. Open this page in Chrome, Edge, Firefox or Safari itself, not inside another app."); return; }
      note("Preparing the passkey step…");
      const question = await passkeys.askAbout(api, card.card_id, timeoutMs);
      if (!box.isConnected) return;
      if (!question.ok) { box.replaceChildren(); note(question.reason, "bad"); return; }
      const known = (question.body.credential_ids ?? []).length > 0;
      const options = await passkeys.askToRegister(api, timeoutMs);
      if (!box.isConnected) return;
      note(problem, "bad");
      const setUp = el("button", { type: "button", "data-testid": "passkey-register", ...(known ? {} : { class: "primary" }) }, known ? "Set up another device" : "Set up a passkey on this device");
      setUp.addEventListener("click", async () => {
        setUp.disabled = true;
        ready(null);
        let made;
        try { made = await passkeys.register(api, options.body, { timeoutMs }); } catch (error) { made = { ok: false, reason: passkeyProblem(error) }; }
        if (!box.isConnected) return;
        const known = await passkeyStep({ box, line, back }, ready, made.ok ? "" : made.reason);
        if (!known) (box.querySelector("button") ?? back).focus();
      }, { once: true });
      box.replaceChildren(
        el("p", { "data-testid": "passkey-why" }, known ? "This approval needs the owner's passkey. Your device asks for your fingerprint, face or PIN, and signs this supplier, these items, this amount and this quote. The signature counts once." : "This approval needs the owner's passkey. This demo run has none yet, so first set one up on this device."),
        el("p", { class: "note", "data-testid": "passkey-demo-note" }, "This shows the step. It doesn't prove who you are: any visitor can register their own device for their own demo run. Your fingerprint, face or PIN stays on your device, and we keep only a public key. Your device lists the passkey as SpendWrit demo, and you can delete it there afterwards."),
        el("p", { class: "note", "data-testid": "passkey-hint" }, el("strong", {}, "On Windows"), ", choose Windows Hello when you are asked where to save the passkey. ", el("strong", {}, "On an iPhone"), ", if it can't save the passkey, open Settings, find AutoFill & Passwords, turn on Passwords under AutoFill From, and try again."),
        ...(options.ok ? [el("div", { class: "card-buttons" }, setUp)] : []));
      if (!options.ok && !known) note([problem, options.reason].filter(Boolean).join(" "), "bad");
      if (known) ready(question.body);
      return known;
    };

    const confirm = (decision) => {
      const needsPasskey = decision === "approve" && card.gate.step_up_required;
      let question = null;
      busy.add(card.card_id);
      const request_id = newId();
      const go = el("button", { type: "button", class: "primary", "data-testid": "approval-confirm" }, decision === "approve" ? `Approve ${money(card.signed_fields.amount)}${needsPasskey ? " with your passkey" : ""}` : "Deny this purchase");
      const passkeyBox = needsPasskey ? el("div", { "data-testid": "passkey-step" }) : null;
      const passkeyLine = needsPasskey ? el("p", { role: "status", "data-testid": "passkey-result" }) : null;
      const checked = decision === "approve" && card.payout_change ? el("input", { type: "checkbox", "data-testid": "approval-payout-confirm" }) : null;
      if (checked) {
        go.disabled = true;
        checked.addEventListener("change", () => { go.disabled = !checked.checked; });
      }
      const back = el("button", { type: "button", "data-testid": "approval-cancel" }, "Go back");
      result.replaceChildren();
      actions.replaceChildren(el("div", { class: "card-confirm", role: "group", "aria-label": decision === "approve" ? "Confirm approval" : "Confirm denial" },
        el("p", {}, decision === "approve" ? "Approving lets the authority pay this supplier exactly this amount, once." : "Denying ends this purchase."),
        el("dl", { class: "card-facts" },
          field("Sends", el("code", {}, `POST /api/approvals/${card.card_id}/decision`)),
          field("Request ID", el("code", { "data-testid": "approval-request-id" }, request_id)),
          field("Decision digest", el("code", { "data-testid": "approval-digest" }, card.gate.decision_digest))),
        checked ? el("p", {}, el("label", {}, checked, " I checked this change with the supplier another way, and the new details are right.")) : null,
        passkeyBox,
        passkeyLine,
        el("div", { class: "card-buttons" }, go, back)));
      if (needsPasskey) {
        go.hidden = true;
        void passkeyStep({ box: passkeyBox, line: passkeyLine, back }, (q) => { question = q; go.hidden = !q; if (q) (checked && !checked.checked ? checked : go).focus(); });
        back.focus();
      } else go.focus();
      back.addEventListener("click", () => { busy.delete(card.card_id); choices(); actions.querySelector(`[data-decision="${decision}"]`)?.focus(); });
      go.addEventListener("click", async () => {
        let step_up;
        if (needsPasskey) {
          go.disabled = true;
          try { step_up = await passkeys.answer(question); } catch (error) {
            // Nothing was sent. A question can be asked again, so start the step over.
            if (!go.isConnected) return;
            confirm(decision);
            say("bad", passkeyProblem(error));
            return;
          }
          if (!go.isConnected) return;
        }
        actions.replaceChildren();
        say("plain", "Sending your decision…");
        const sent_at = Date.now();
        sent.set(card.card_id, item);
        const answer = await decide(api, card, decision, request_id, timeoutMs, step_up, checked?.checked === true);
        if (answer.kind === "unknown") { await check(request_id, sent_at + timeoutMs); return; }
        sent.delete(card.card_id);
        busy.delete(card.card_id);
        if (answer.kind === "decided") { finish(answer.state); return; }
        choices();
        say("bad", `Refused: ${answer.reason}`, answer.reason_code ? el("code", { class: "card-reason", title: "Reason code" }, answer.reason_code) : null);
      }, { once: true });
    };

    function choices() {
      const buttons = ["approve", "deny"].map((decision) => {
        const why = whyNot(card, persona, decision);
        const button = el("button", { type: "button", "data-testid": `approval-${decision}`, "data-decision": decision, ...(decision === "approve" ? { class: "primary" } : {}), ...(why ? { disabled: "", "aria-describedby": `${heading}-why` } : {}) }, decision === "approve" ? "Review and approve" : "Deny");
        button.addEventListener("click", () => confirm(decision));
        return button;
      });
      const why = whyNot(card, persona, "approve");
      actions.replaceChildren(el("div", { class: "card-buttons" }, ...buttons), ...(why ? [el("p", { id: `${heading}-why`, class: "note", "data-testid": "approval-why-not" }, why)] : []));
    }
    choices();
    return item;
  }

  function tell() {
    const { text, count } = caption;
    const about = count === undefined || decided?.by !== persona?.actor_id ? null : decided; // another persona's Show list may not have it
    const parts = [
      about ? el("strong", { "data-testid": "inbox-decided", "data-tone": about.state === "approved" ? "good" : "plain" }, `${STATUS[about.state]}: ${about.amount} to `, theirs(about.payee), `. You can find it under “${about.state}” in the Show list.`) : null,
      count !== undefined && ownerWaiting && persona?.role === "manager" ? el("strong", { "data-testid": "inbox-owner-needed", "data-tone": "warn" }, "A purchase is waiting for the owner. The manager can't approve it. Switch to the owner under “Acting as” at the top of the page.") : null,
    ].filter(Boolean);
    line.replaceChildren(...parts, count === 0 && parts.length ? (about ? "Nothing else is waiting here." : "Nothing is waiting for the manager.") : text);
  }
  const show = (text, items = [], count = undefined) => { drawn = ""; caption = { text, count }; tell(); list.replaceChildren(...items); };

  /** Someone is confirming a card or a decision is being sent. One with no known result is kept through a redraw. */
  const inUse = () => [...busy].some((id) => !sent.has(id));

  async function refresh({ quiet = false } = {}) {
    if (quiet && inUse()) return;
    const mine = ++latest;
    if (!persona) { show("Approvals need a session signed by the authority. There is none on this page yet."); return; }
    if (!APPROVERS.includes(persona.role)) { show("Switch to the manager or owner persona to see purchases waiting for approval."); return; }
    if (!quiet) line.textContent = "Loading…";
    let answer = null;
    try { answer = await requestJson(api, `/api/approvals?status=${encodeURIComponent(filter?.value ?? "pending")}`, {}, timeoutMs); } catch { /* reported below */ }
    if (mine !== latest || (quiet && inUse())) return;
    const items = answer?.status === 200 ? answer.body?.items : null;
    if (!Array.isArray(items)) {
      if (!quiet) show(answer ? `The inbox could not be loaded (HTTP ${answer.status}). Select Refresh to try again.` : "The authority could not be reached. Select Refresh to try again.");
      return;
    }
    // Only for the cards that can be shown. Background only, so a slow or failed read never holds a card back for long.
    const purchases = await Promise.all(items.map((card) => (readable(card) ? readPurchase(api, card.request_id, Math.min(timeoutMs, 5000)) : null)));
    if (mine !== latest || (quiet && inUse())) return;
    if ((filter?.value ?? "pending") === "pending") {
      waiting = new Set(items.filter((card) => card?.status === "pending").map((card) => card.card_id));
      // Another purchase waits now: the last decision's line above it would read as if it were about that one.
      if (decided?.by === persona.actor_id && [...waiting].some((id) => !decided.waiting.has(id))) { decided = null; tell(); }
    }
    const now = JSON.stringify([persona, items, purchases]);
    if (quiet && now === drawn) return; // unchanged: keep the focus, an open note and any message
    // The authority's own word on a card settles a decision that got no answer here.
    for (const card of items) if (card?.status !== "pending") sent.delete(card?.card_id);
    busy.clear();
    for (const id of sent.keys()) busy.add(id);
    const others = items.map((card, i) => [card, purchases[i]]).filter(([card]) => !sent.has(card?.card_id));
    const count = others.length + sent.size;
    show(count === 0 ? "Nothing here." : `${count} purchase${count === 1 ? "" : "s"}.`, [...sent.values(), ...others.map(([card, purchase]) => cardItem(card, purchase))], (filter?.value ?? "pending") === "pending" ? count : undefined);
    drawn = now;
  }

  reload?.addEventListener("click", () => void refresh());
  filter?.addEventListener("change", () => void refresh());
  setInterval(() => { if (!doc.hidden && APPROVERS.includes(persona?.role) && (filter?.value ?? "pending") === "pending") void refresh({ quiet: true }); }, REFRESH_MS);
  show("Approvals need a session signed by the authority. There is none on this page yet.");
  return {
    refresh,
    setPersona(view) {
      // Another run, or this one was reset. No session at all (null) says nothing about the run.
      if (view && run !== null && view.demo_run !== run) { sent.clear(); decided = null; waiting = new Set(); }
      if (view) run = view.demo_run;
      persona = view;
      return refresh();
    },
    ownerWaits(yes) {
      if (yes === ownerWaiting) return;
      ownerWaiting = yes;
      if (yes) decided = null;
      if (caption.count !== undefined) tell();
    },
    focus() { const h = root.querySelector("h2"); h?.scrollIntoView({ block: "start" }); h?.focus(); },
  };
}
