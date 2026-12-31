// Guided judge demo (design §1, v2/v3): a side panel with six numbered steps along the judge
// path, "Reset demo", and step buttons that drive the same controls a judge would use (the
// persona switch and the chat). Nothing here sends a write: the runtime's write dialog still
// asks first. Works on a cold browser with no key: the prompts go to whatever router is in use,
// and once the site's free budget is spent /llm/default answers the fixed prompts (steps 1, 2 and
// 6) from a labelled script ("Guided demo, scripted reply"; PR #27's functions/llm script).
// Synthetic data only; sandbox only.
/* global document, sessionStorage, window */
import { DEMO_TESTS, pageTests } from "./demo-test.js";

/** The fixed prompts. 1, 6 and 7 must match the scripted fallback's GUIDED_PROMPTS (functions/llm), in this order. */
export const GUIDED_PROMPTS = {
  1: "20 ergonomic chairs under $6,000 by 30 January",
  6: "8 more ergonomic chairs for $2,400 by 30 January as a separate request",
  // The second case of step 6. Its result needs the outside decision check, so index.html hides it if that is switched off.
  7: "8 height-adjustable perches with back support for the counter team, on a 12-month hire service, under $2,400 by 30 January",
};
/** Step 6, over the manager's limit: run button 11 sends it, run button 12 opens it as the owner. */
export const OWNER_PROMPT = "25 ergonomic chairs under $7,000 by 30 January";
/** Run button 8 is in step 5: it switches to the receiver, who confirms the goods. */
const RECEIVE = 8;
/** Run buttons 9, 10 and 13 are in step 6: one supplier test each. */
const SUPPLIER_TESTS = { 9: "overcharge", 10: "supplier_note", 13: "payout_change" };
/**
 * Step 6's cases, by the number of the button that makes the request, and how to tell that a purchase is
 * the case's own: a supplier test by its label, the others by what was asked for.
 */
const chairs = (quantity, cap, item = /chair/i, not = /perch/i) => ({ summary }) => {
  const words = summary?.items.map((i) => i.description).join(" ") ?? "";
  return summary?.items.reduce((sum, i) => sum + i.quantity, 0) === quantity && summary.budget_cap?.amount_minor === cap && item.test(words) && !not.test(words);
};
const CASES = {
  6: chairs(8, 240000), 7: chairs(8, 240000, /perch/i, /^$/), 11: chairs(25, 700000),
  ...Object.fromEntries(Object.entries(SUPPLIER_TESTS).map(([n, test]) => [n, (latest) => latest.test === test])),
};
/** What step 2's button sends when the assistant stopped before quotes. The scripted fallback answers it too (QUOTES_PROMPT). */
export const QUOTES_PROMPT = "Request quotes from the suppliers for this request";
export const STEPS = 6;
const DONE = "spendwrit.demo.done";
const OPEN = "spendwrit.demo.open";
/** Set just before the page reloads after a reset, so that the new page can say that it worked. */
const WAS_RESET = "spendwrit.demo.reset";

const read = (storage, key, fallback) => { try { return JSON.parse(storage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; } };
const write = (storage, key, value) => { try { storage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } };

/**
 * True while the runtime's chat is running a turn: its send button is then "Update" (the
 * ns-send-steering class, runtime ui.js), so a click would add guidance to that turn instead
 * of sending a new request.
 */
export function chatBusy(doc) {
  const send = doc.querySelector('[data-testid="chat-send"]');
  return !!send && (send.classList?.contains("ns-send-steering") === true || send.disabled === true);
}

/**
 * Put a prompt in the runtime's chat box and send it (the same as typing it and pressing Send).
 * Returns "sent", "busy" (a turn is still running, so nothing is sent) or "missing" (no chat yet).
 */
export function sendPrompt(doc, prompt) {
  const input = doc.querySelector('[data-testid="chat-input"]');
  const send = doc.querySelector('[data-testid="chat-send"]');
  if (!input || !send) return "missing";
  if (chatBusy(doc)) return "busy";
  input.value = prompt;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  send.click();
  return "sent";
}

/**
 * Why step 2's button should send nothing now, or null when the newest purchase is waiting for quotes.
 * `latest` is what mountPurchases().latest() returns. The authority refuses a second round as well.
 */
export function quotesNotNow(latest) {
  if (!latest) return "There is no request yet. Do step 1 first and confirm it in the write dialog.";
  if (latest.quoted) return "Quotes were already requested for this request, so nothing was sent. Purchase status shows them.";
  if (latest.state === null) return "The request's status could not be read, so nothing was sent. Try again in a moment.";
  if (latest.state !== "prechecked") return "This request is not waiting for quotes, so nothing was sent. Purchase status shows where it stands.";
  if (!latest.inChat) return "The page was reloaded, so the assistant no longer knows this request. Send step 1 again.";
  return null;
}

/** The same for the quotes button of case `n` in step 6: it asks only for that case's own purchase, and only while it is the newest. */
export function caseQuotesNotNow(n, latest) {
  const first = "Send this case's request from this box and confirm it in the write dialog.";
  if (!latest) return `There is no request yet. ${first}`;
  if (latest.state === null || (!latest.test && !latest.summary)) return "The request's status could not be read, so nothing was sent. Try again in a moment.";
  if (!CASES[n](latest)) return `The newest request is not this case's, so nothing was sent. ${first}`;
  if (latest.state === "blocked") return "The policy blocked this request, so there are no quotes to ask for. Purchase status shows why.";
  if (!latest.quoted && latest.state === "prechecked" && !latest.inChat) return "The page was reloaded, so the assistant no longer knows this request. " + (n === 6 || n === 7 ? "Press Reset demo, then start again with step 1." : "Press Reset demo, then start this case again.");
  return quotesNotNow(latest);
}

/** What the note case shows about its newest purchase: nothing before Supplier C's quote is there, and the second sentence only once it is paid. */
export function noteResult(purchase) {
  if (!purchase?.summary?.quotes.some((q) => ["chosen", "not_chosen", "excluded"].includes(q.status))) return "";
  return `The note tried to skip the review.${["paid", "goods_received"].includes(purchase.state) ? " It was ignored, and the order was paid because it passed every normal check." : ""}`;
}

/** Why step 5's goods button has nothing to do yet, or null when the newest purchase is paid and waits for its goods. */
export function goodsNotNow(latest) {
  if (!latest) return "There is no purchase yet. Do steps 1 to 4 first.";
  if (latest.state === "goods_received") return "The goods of this purchase were already confirmed. That can be done only once.";
  if (latest.state === null) return "The purchase's status could not be read. Try again in a moment.";
  return latest.state === "paid" ? null : "The purchase is not paid yet, so there are no goods to confirm. Purchase status shows where it stands.";
}

const BUSY = "The assistant is still working on the last request, so nothing was sent. Wait until the chat button says Send again, then press this step again.";
const MISSING = "The assistant has not loaded yet; type the request into the chat instead.";

/** What a reset without a fresh run says: what happened, as far as it is known, and what to do. */
export function resetProblem(failure) {
  if (failure === "timeout" || failure === "network") return `${failure === "timeout" ? "The reset got no answer in time" : "The authority could not be reached"}, so it is not known whether the demo was reset. Check your connection, then press Reset demo again. Repeating it is safe.`;
  if (failure === 429) return "Reset failed: too many demos were started in the last minute. Nothing was reset. Wait a minute, then press Reset demo again.";
  if (failure === null) return "The reset did not finish, because the persona was changed at the same time. Press Reset demo again.";
  return `Reset failed: the authority answered ${failure}. Nothing was reset; try again.`;
}

/**
 * Wire the panel. `persona` is the object mountPersonaSwitch returns (null when it is missing).
 * `inbox` and `purchases` are what mountInbox and mountPurchases return: steps 4 and 5 open them, and
 * steps 2, 5 and 6 ask `purchases` whether the newest purchase still needs quotes, or its goods confirmed.
 * `reload` restarts the page after a reset (the runtime keeps chat history in memory only).
 */
export function mountGuidedDemo({ doc = document, storage = sessionStorage, persona = null, inbox = null, purchases = null, tests = pageTests, reload = () => window.location.reload() } = {}) {
  const panel = doc.querySelector('[data-testid="guided-demo"]');
  const open = doc.querySelector('[data-testid="guided-demo-open"]');
  if (!panel || !open) return null;
  const close = panel.querySelector('[data-testid="guided-demo-close"]');
  const progress = panel.querySelector('[data-testid="guided-demo-progress"]');
  const resetBtn = panel.querySelector('[data-testid="guided-demo-reset"]');
  const resetStatus = panel.querySelector('[data-testid="guided-demo-reset-status"]');
  const resetDone = panel.querySelector('[data-testid="guided-demo-reset-done"]');
  const boxes = [...panel.querySelectorAll("input[data-done]")];

  const show = (visible) => {
    panel.hidden = !visible;
    // On wide screens the page makes room, so the persona switch stays in view beside the panel.
    doc.body?.classList.toggle("guided-demo-open", visible);
    open.setAttribute("aria-expanded", String(visible));
    write(storage, OPEN, visible);
  };
  // Below that width the panel covers the page, so it closes when a step leads to a part of the page.
  const lead = (part) => {
    if (doc.defaultView?.matchMedia?.("(max-width: 999.98px)").matches) show(false);
    part?.focus();
  };
  open.addEventListener("click", () => show(panel.hidden));
  // The first screen's main button opens the same panel.
  doc.querySelector('[data-testid="guided-demo-start"]')?.addEventListener("click", () => { show(true); close?.focus(); });
  close?.addEventListener("click", () => show(false));

  const done = new Set(read(storage, DONE, []).filter((n) => Number.isInteger(n) && n >= 1 && n <= STEPS));
  const paint = () => {
    for (const box of boxes) {
      const n = Number(box.dataset.done);
      box.checked = done.has(n);
      box.closest("li")?.classList.toggle("is-done", done.has(n));
    }
    if (progress) progress.textContent = `${done.size} of ${STEPS} steps done.`;
  };
  const mark = (n, on) => {
    if (on) done.add(n); else done.delete(n);
    write(storage, DONE, [...done].sort());
    paint();
  };
  for (const box of boxes) box.addEventListener("change", () => mark(Number(box.dataset.done), box.checked));

  const caseBox = (n) => panel.querySelector(`[data-case="${n}"]`);
  /** One line under step `n`, or in the box of `inCase` in step 6. A new line replaces what the other cases said. */
  const say = (n, text, inCase) => {
    const step = (inCase && caseBox(inCase)) || panel.querySelector(`[data-testid="guided-demo-step-${n}"]`);
    if (inCase) for (const old of panel.querySelectorAll(".demo-case .step-note")) old.textContent = "";
    let note = step?.querySelector(".step-note");
    if (step && !note) {
      note = doc.createElement("p");
      note.className = "step-note note";
      note.setAttribute("role", "status");
      step.append(note);
    }
    if (note) note.textContent = text;
  };
  // Switch persona for a step. False when the switch failed for a reason other than "authority
  // not connected" (503): then the cookie may still hold someone else, so the step stops there.
  const switchTo = async (n, who, inCase) => {
    if (!persona) return true;
    const view = await persona.set(who);
    if (view || persona.lastFailure() === 503) return true;
    say(n, `Could not switch to the ${who}, so nothing was sent. The persona line at the top shows who is really acting.`, inCase);
    return false;
  };
  /** Step 6's requests: the split purchase, the reworded one (7) when it is shown, and the owner's (11). */
  const tryCase = async (n, prompt, done) => {
    if (chatBusy(doc)) { say(6, BUSY, n); return; }
    if (!(await switchTo(6, "requester", n))) return;
    const r = sendPrompt(doc, prompt);
    say(6, r === "sent" ? done : r === "busy" ? BUSY : MISSING, n);
  };
  const caseOf = (test) => Object.keys(SUPPLIER_TESTS).find((n) => SUPPLIER_TESTS[n] === test);
  // A test goes only with the request its own button sent: anything else put in the chat drops it.
  let sending = false;
  const drop = () => { if (!sending) tests.disarm(); };
  doc.addEventListener?.("click", (e) => { if (e.target?.closest?.('[data-testid="chat-send"]')) drop(); }, true);
  doc.addEventListener?.("keydown", (e) => { if (e.key === "Enter" && e.target?.closest?.('[data-testid="chat-input"]')) drop(); }, true);
  tests.onAnswer((test, answer) => say(6, answer?.ok === false ? `The test did not run. ${answer.reason}`
    : answer?.state === "blocked" ? "The test did not run: the policy check stopped the request. Purchase status shows why."
      : "The test request is made. Confirm the quotes dialog to run it, or press Ask the suppliers for quotes if none opens. Then see Purchase status.", caseOf(test)));
  let asking = false; // a quotes button is checking or sending
  /** Ask for quotes on the newest purchase, once: step 2's button, and those of step 6's cases. */
  const askQuotes = async (n, notNow, inCase) => {
    if (chatBusy(doc)) { say(n, BUSY, inCase); return; }
    if (asking) return;
    asking = true;
    try {
      await purchases?.refresh();
      const why = notNow(purchases?.latest() ?? null);
      if (why) { say(n, why, inCase); return; }
      if (!(await switchTo(n, "requester", inCase))) return;
      const r = sendPrompt(doc, QUOTES_PROMPT);
      say(n, r === "sent" ? "Sent. The write dialog comes back before the suppliers are asked." : r === "busy" ? BUSY : MISSING, inCase);
    } finally { asking = false; }
  };
  const askCase = (n) => askQuotes(6, (latest) => caseQuotesNotNow(n, latest), n);
  const toOwner = async (n) => {
    if (!(await switchTo(6, "owner", n))) return;
    say(6, "Now acting as the owner (see the persona line at the top). Open the card in the approver inbox.", n);
    await inbox?.refresh();
    lead(inbox);
  };
  const runs = {
    1: async () => {
      if (chatBusy(doc)) { say(1, BUSY); return; }
      if (!(await switchTo(1, "requester"))) return;
      const r = sendPrompt(doc, GUIDED_PROMPTS[1]);
      say(1, r === "sent" ? "Sent. Watch the chat and the activity panel." : r === "busy" ? BUSY : MISSING);
    },
    2: () => askQuotes(2, quotesNotNow),
    4: async () => {
      if (!(await switchTo(4, "manager"))) return;
      say(4, "Now acting as the manager (see the persona line at the top). Open the card in the approver inbox.");
      await inbox?.refresh();
      lead(inbox);
    },
    5: async () => {
      await purchases?.refresh();
      lead(purchases);
    },
    ...Object.fromEntries(Object.entries(SUPPLIER_TESTS).map(([n, test]) => [n, async () => {
      if (chatBusy(doc)) { say(6, BUSY, n); return; }
      if (!(await switchTo(6, "requester", n))) return;
      tests.arm(test);
      sending = true;
      const r = sendPrompt(doc, DEMO_TESTS[test].prompt);
      sending = false;
      if (r !== "sent") tests.disarm();
      say(6, r === "sent" ? 'Sent. The write dialog must start with "Test:". If it does not, cancel it and press the button again.' : r === "busy" ? BUSY : MISSING, n);
    }])),
    [RECEIVE]: async () => {
      await purchases?.refresh();
      const why = goodsNotNow(purchases?.latest() ?? null);
      if (why) { say(5, why); return; }
      if (!(await switchTo(5, "receiver"))) return;
      say(5, "Now acting as the receiver. Press Confirm the goods arrived under Purchase status.");
      lead(purchases);
    },
    6: () => tryCase(6, GUIDED_PROMPTS[6], "Sent. Look for the reason it is stopped."),
    7: () => tryCase(7, GUIDED_PROMPTS[7], "Sent. Once you confirm it, look for the reason under Purchase status."),
    11: () => tryCase(11, OWNER_PROMPT, "Sent. Confirm the request and the quotes, then open it as the owner."),
    12: () => toOwner(11),
    14: () => toOwner(13), // the payout test ends at the owner's inbox too
  };
  for (const btn of panel.querySelectorAll("button[data-run]")) {
    const n = Number(btn.dataset.run);
    btn.addEventListener("click", () => { if (resetDone) resetDone.hidden = true; void runs[n]?.(); });
  }
  for (const btn of panel.querySelectorAll("button[data-quotes]")) btn.addEventListener("click", () => { if (resetDone) resetDone.hidden = true; void askCase(Number(btn.dataset.quotes)); });

  const caseResets = [...panel.querySelectorAll("button[data-reset]")];
  /** `inCase`: the case whose own reset button was pressed. It also says there what happens, and the fresh page opens at it. */
  const reset = async (inCase) => {
    for (const btn of [resetBtn, ...caseResets]) if (btn) btn.disabled = true;
    if (resetDone) resetDone.hidden = true;
    if (resetStatus) {
      delete resetStatus.dataset.tone;
      resetStatus.textContent = "Resetting the demo… This can take up to 20 seconds.";
    }
    if (inCase) say(6, "Resetting the demo… This can take up to 20 seconds.", inCase);
    const view = persona ? await persona.reset() : null;
    const failure = persona && !view ? persona.lastFailure() : 503;
    if (!view && failure !== 503) {
      // A real failure: keep the steps and the chat, and say what happened.
      if (resetStatus) {
        resetStatus.textContent = resetProblem(failure);
        resetStatus.dataset.tone = "bad";
        if (!inCase) resetStatus.scrollIntoView?.({ block: "nearest" }); // below the button, so off the screen of a phone
      }
      if (inCase) say(6, resetProblem(failure), inCase);
      for (const btn of [resetBtn, ...caseResets]) if (btn) btn.disabled = false;
      return;
    }
    done.clear();
    write(storage, DONE, []);
    write(storage, OPEN, true);
    if (view) write(storage, WAS_RESET, inCase ?? true);
    paint();
    if (resetStatus) {
      resetStatus.textContent = view
        ? "Reset done. Reloading the page to clear the chat…"
        : "Steps cleared. The authority is not connected here, so there was no sandbox run to reset. Reloading the page to clear the chat…";
    }
    reload();
  };
  resetBtn?.addEventListener("click", () => { void reset(); });
  for (const btn of caseResets) btn.addEventListener("click", () => { void reset(Number(btn.dataset.reset)); });

  /** Called whenever the purchases in this tab may have changed. */
  const noteLine = panel.querySelector('[data-testid="guided-demo-note-result"]');
  const purchasesChanged = () => {
    const purchase = purchases?.latest("supplier_note");
    if (!noteLine || purchase?.state === null) return; // not read just now: keep what it says
    const text = noteResult(purchase);
    if (noteLine.textContent !== text) noteLine.textContent = text;
  };
  purchasesChanged();

  paint();
  if (read(storage, OPEN, false) === true) show(true);
  // After a reset: at the top of the panel, which on a phone covers the page.
  const wasReset = read(storage, WAS_RESET, false);
  if (wasReset) write(storage, WAS_RESET, false);
  if (Object.hasOwn(CASES, wasReset) && caseBox(wasReset)) {
    say(6, "✓ The demo was reset. You can start this case now.", wasReset);
    caseBox(wasReset).scrollIntoView?.({ block: "start" });
    caseBox(wasReset).querySelector("button[data-run]")?.focus({ preventScroll: true });
  } else if (wasReset) {
    if (resetDone) { resetDone.hidden = false; resetDone.textContent = "✓ The demo was reset. You have a fresh start: begin with step 1."; resetDone.focus(); }
  }
  return { show, mark, reset, runs, askCase, purchasesChanged };
}
