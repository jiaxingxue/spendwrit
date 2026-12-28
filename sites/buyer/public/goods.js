// Goods received (design §2.3 step 11): once a purchase is paid, the receiver confirms on its status
// that the goods arrived. The authority decides who may confirm and records it once; what is hidden
// or shown here only saves a refused press.
//
// One press sends one confirmation, under the request ID shown before it is sent. If no clear answer
// comes back, the page reads what happened to that request ID. It never sends it again by itself.
/* global crypto */
import { el, readStatus, requestJson } from "./dom.js";

/** A confirmation with no answer may still be on its way for this long; until then "no record" proves nothing. */
const STILL_ARRIVING_MS = 60_000;

const pathOf = (requisition_id) => `/api/requisitions/${encodeURIComponent(requisition_id)}/goods-received`;

/**
 * Send one confirmation, once.
 * :return: { kind: "confirmed" } | { kind: "refused", reason } | { kind: "unknown" }
 */
export async function confirmGoods(api, requisition_id, request_id, timeoutMs) {
  let answer;
  try {
    answer = await requestJson(api, pathOf(requisition_id), {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": request_id },
      body: JSON.stringify({ received: true }),
    }, timeoutMs);
  } catch {
    return { kind: "unknown" };
  }
  const { status, body } = answer;
  if (status >= 400 && status < 500) return { kind: "refused", reason: body?.detail ?? body?.title ?? `The authority answered HTTP ${status}.` };
  return (status === 200 || status === 201) && body?.request_id === request_id && body.state === "goods_received" ? { kind: "confirmed" } : { kind: "unknown" };
}

/** What happened to a confirmation that got no clear answer: confirmed, not received, or still unknown. */
export async function settleGoods(api, request_id, timeoutMs) {
  const status = await readStatus(api, request_id, timeoutMs);
  if (status?.known === false) return { kind: "not_received" };
  return status?.known === true && status.state === "goods_received" ? { kind: "confirmed" } : { kind: "unknown" };
}

/**
 * The part of one paid purchase that waits for its goods. `node` stays the same element while the
 * status around it is drawn again, so a confirmation in progress is never lost.
 *
 * :param onConfirmed: Called once the authority has recorded the confirmation, or says that the purchase moved on.
 */
export function goodsControl({ requisition_id, api, onConfirmed = () => {}, newId = () => crypto.randomUUID(), timeoutMs = 30_000 }) {
  const actions = el("div", { class: "card-actions" });
  // Not a live region of its own: the purchase list around it already is one.
  const result = el("div", { "data-testid": "goods-result", tabindex: "-1" });
  const node = el("div", { class: "goods", "data-testid": "goods" }, actions, result);
  let role;
  let busy = false; // confirming, sending, or sent with no known result

  const say = (tone, ...text) => { result.dataset.tone = tone; result.replaceChildren(...(text.length ? [el("p", {}, ...text)] : [])); };
  const done = () => { busy = false; actions.replaceChildren(); say("good", "Confirmed: the goods arrived."); onConfirmed(); };

  function offer() {
    busy = false;
    if (role !== "receiver") {
      actions.replaceChildren(el("p", { "data-testid": "goods-waiting" }, el("strong", {}, "Next: "), "the receiver confirms that the goods arrived. It can't be the person who asked for or approved the purchase. To try it, switch to the receiver persona."));
      return;
    }
    const button = el("button", { type: "button", class: "primary", "data-testid": "goods-received" }, "Confirm the goods arrived");
    button.addEventListener("click", review);
    actions.replaceChildren(el("p", {}, "Have the goods arrived? You can confirm it once."), el("div", { class: "card-buttons" }, button));
  }

  function review() {
    busy = true;
    say("plain");
    const request_id = newId();
    const go = el("button", { type: "button", class: "primary", "data-testid": "goods-confirm" }, "Yes, the goods arrived");
    const back = el("button", { type: "button", "data-testid": "goods-cancel" }, "Go back");
    actions.replaceChildren(el("div", { class: "card-confirm", role: "group", "aria-label": "Confirm that the goods arrived" },
      el("p", {}, "This records a signed receipt that the goods arrived. It can't be undone, and it moves no money."),
      el("dl", { class: "card-facts" },
        el("div", {}, el("dt", {}, "Sends"), el("dd", {}, el("code", {}, `POST ${pathOf(requisition_id)}`))),
        el("div", {}, el("dt", {}, "Request ID"), el("dd", {}, el("code", { "data-testid": "goods-request-id" }, request_id)))),
      el("div", { class: "card-buttons" }, go, back)));
    go.focus();
    back.addEventListener("click", () => { offer(); actions.querySelector("button")?.focus(); });
    go.addEventListener("click", async () => {
      actions.replaceChildren();
      say("plain", "Sending your confirmation…");
      result.focus(); // the button that had it is gone
      const sent_at = Date.now();
      const answer = await confirmGoods(api, requisition_id, request_id, timeoutMs);
      if (answer.kind === "confirmed") { done(); return; }
      if (answer.kind === "unknown") { await check(request_id, sent_at + timeoutMs); return; }
      offer();
      say("bad", `Refused: ${answer.reason}`);
      onConfirmed(); // someone else may have confirmed it: read the status again
    }, { once: true });
  }

  // Asking what happened changes nothing, so it may be repeated; the confirmation itself may not.
  async function check(request_id, sent_at) {
    actions.replaceChildren();
    say("warn", "No clear answer came back. Checking what happened to request ", el("code", {}, request_id), "…");
    const now = await settleGoods(api, request_id, timeoutMs);
    if (now.kind === "confirmed") { done(); return; }
    if (now.kind === "not_received" && Date.now() - sent_at > STILL_ARRIVING_MS) {
      offer();
      say("warn", "The authority did not receive that confirmation, so you can confirm again.");
      return;
    }
    const again = el("button", { type: "button", "data-testid": "goods-check-status" }, "Check status");
    again.addEventListener("click", () => void check(request_id, sent_at));
    actions.replaceChildren(again);
    say("warn", now.kind === "not_received" ? "Outcome unknown. The authority has no record of the confirmation yet, but it may still arrive. It was not sent again; check again in a minute or two. Request " : "Outcome unknown. The confirmation was not sent again. Request ", el("code", {}, request_id), ".");
  }

  return {
    node,
    /** Who is acting now. A confirmation that was already sent stays as it is; one only being reviewed is dropped. */
    setRole(next) {
      if (next === role) return;
      role = next;
      if (busy && !actions.querySelector('[data-testid="goods-confirm"]')) return;
      say("plain");
      offer();
    },
  };
}
