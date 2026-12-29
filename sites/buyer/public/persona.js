// Labelled persona switch (design §1 judge path, §4 "Sessions and personas"). The persona comes
// from the authority's signed session: POST /api/session issues the HttpOnly cookie
// `__Host-spendwrit_session` and answers with the persona it signed; GET /api/session reads it
// back. The page never builds or reads the cookie itself. When the authority is not connected
// on a deployment (the /api forwarder answers 503), the switch still shows the chosen persona
// but labels it "unsigned": nothing can be submitted as that persona there.
// Every persona is a synthetic member of the fictional Juniper Bakery Co.
/* global document, sessionStorage, fetch */
import { requestJson } from "./dom.js";

export const PERSONAS = ["requester", "manager", "receiver", "owner"];
const SAVED = "spendwrit.persona";

/** Every session request ends within these limits, so a lost connection never leaves a control stuck. */
const CHANGE_MS = 12_000;
const READ_MS = 8000;

/** POST /api/session or /api/session/reset as JSON (same origin; the cookie is set by the response): { status, body }. */
export function sessionRequest(api, path, body, timeoutMs = CHANGE_MS) {
  return requestJson(api, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }, timeoutMs);
}

const signedLine = (view) => `Signed in as ${view.display_name ?? view.persona}. This is your own private demo; other visitors can't see it.`;
const unsignedLine = (status) => (status === 503
  ? "Session: unsigned. The authority is not connected on this deployment, so nothing can be submitted as this persona here."
  : `Session: unsigned. The authority answered ${status}; nothing can be submitted as this persona until it signs one.`);

/**
 * Wire the switch. Returns { set(persona), reset(), ready, lastFailure() } for the guided demo.
 * `reset()` gives the persona view once a fresh run is signed, or null when that is not known.
 * Later answers win over earlier ones only if they belong to the latest request (no flicker on
 * fast switching).
 *
 * Only a persona the authority confirmed is ever shown as the one acting. While a switch is in
 * flight the confirmed persona stays on screen. If the switch fails for any reason other than
 * "authority not connected" (503), the page re-reads GET /api/session and shows what the cookie
 * really holds, with the error. Only when there is no signed persona at all (503, or no cookie)
 * is the chosen persona shown, and then always labelled "unsigned".
 *
 * `onSigned` gets each persona view the authority confirmed, and null when none is signed any more.
 */
export function mountPersonaSwitch({ doc = document, storage = sessionStorage, api = fetch, onSigned = () => {}, timeouts = {} } = {}) {
  const select = doc.querySelector('[data-testid="persona-switch"]');
  const current = doc.querySelector('[data-testid="persona-current"]');
  const line = doc.querySelector('[data-testid="persona-session"]');
  const run = doc.querySelector('[data-testid="persona-run"]');
  if (!select || !current) return null;
  const { change = CHANGE_MS, read = READ_MS } = timeouts;
  const readSession = () => requestJson(api, "/api/session", {}, read);
  let seq = 0;
  let confirmed = null; // the last view the authority signed, or null
  let failure = null; // null after a signed answer; 503, another status, "timeout" or "network" after a failed one
  const remember = (persona) => { try { storage.setItem(SAVED, persona); } catch { /* storage blocked */ } };
  const show = (persona, state) => {
    select.value = persona;
    current.textContent = persona;
    current.dataset.session = state;
  };
  const say = (text) => { if (line) line.textContent = text; };
  /** The run ID under Technical details; none while no session is signed. */
  const showRun = (view) => { if (run) run.textContent = view?.demo_run ?? "none yet"; };
  const signed = (view) => {
    confirmed = view;
    failure = null;
    show(view.persona, "signed");
    remember(view.persona);
    say(signedLine(view));
    showRun(view);
    onSigned(view);
    return view;
  };
  const held = (res) => (res && res.status >= 200 && res.status < 300 ? res.body : null);
  const offered = (view) => (view && PERSONAS.includes(view.persona) ? view : null);

  const apply = async (request, persona) => {
    const mine = ++seq;
    if (confirmed) {
      // Keep showing who is really acting until the authority confirms the change.
      show(confirmed.persona, "pending");
      say(`Session: still ${confirmed.persona}; asking the authority to sign ${persona}…`);
    } else {
      show(persona, "pending");
      say("Session: asking the authority to sign this persona…");
    }
    let res = null;
    let lost = "network";
    try { res = await request(); } catch (error) { if (error?.name === "AbortError") lost = "timeout"; }
    if (mine !== seq) return null;
    const view = offered(held(res));
    if (view) return signed(view);
    failure = res ? res.status : lost;
    if (failure === 503) {
      // The authority is not connected: nothing is signed or submitted as anyone here.
      confirmed = null;
      onSigned(null);
      showRun(null);
      show(persona, "unsigned");
      remember(persona);
      say(unsignedLine(503));
      return null;
    }
    // Any other failure: the cookie may still hold an earlier persona. Show what it holds.
    const why = res ? `the authority answered ${res.status}` : lost === "timeout" ? "the authority did not answer in time" : "the authority could not be reached";
    let back = null;
    let backRes = null;
    try { backRes = await readSession(); back = offered(held(backRes)); } catch { /* offline */ }
    if (mine !== seq) return null;
    if (back) {
      signed(back);
      failure = res ? res.status : lost;
      current.dataset.error = "switch-failed";
      say(`Error: could not switch to ${persona} (${why}). Still acting as ${back.display_name ?? back.persona}.`);
      return null;
    }
    confirmed = null;
    onSigned(null);
    showRun(null);
    if (backRes && backRes.status === 401) {
      show(persona, "unsigned");
      say(`Error: could not switch to ${persona} (${why}). No persona is signed, so nothing can be submitted until the authority signs one.`);
    } else {
      show(persona, "unknown");
      current.textContent = "unknown";
      say(`Error: could not switch to ${persona} (${why}), and the current session could not be read. Reload the page before submitting anything.`);
    }
    return null;
  };

  const set = (persona) => {
    delete current.dataset.error;
    return apply(() => sessionRequest(api, "/api/session", { persona }, change), persona);
  };
  const reset = async () => {
    const before = confirmed?.demo_run;
    let view = await apply(() => sessionRequest(api, "/api/session/reset", {}, change), "requester");
    // The answer was lost, but the session read afterwards already holds another run: the reset did happen.
    if (!view && before && confirmed && confirmed.demo_run !== before) view = confirmed;
    // Whoever ends up acting, the run is fresh.
    return view && view.persona !== "requester" ? (await set("requester")) ?? view : view;
  };

  select.addEventListener("change", () => { void set(select.value); });

  // Cold start: read the signed session; with none yet, ask for the saved (or first) persona.
  let saved = null;
  try { saved = storage.getItem(SAVED); } catch { /* storage blocked */ }
  const start = PERSONAS.includes(saved) ? saved : "requester";
  const first = ++seq;
  show(start, "pending");
  const ready = (async () => {
    let res = null;
    try { res = await readSession(); } catch { /* offline */ }
    if (first !== seq) return;
    const now = held(res);
    const view = offered(now);
    if (view) { signed(view); return; }
    // No session yet, or one signed for a persona this menu no longer offers: ask for one it does.
    if ((res && res.status === 401) || now?.persona) {
      await set(start);
      return;
    }
    failure = res ? res.status : "network";
    current.dataset.session = "unsigned";
    say(res ? unsignedLine(res.status) : "Session: unsigned. The authority could not be reached. Reload the page to try again.");
  })();
  return { set, reset, ready, lastFailure: () => failure };
}
