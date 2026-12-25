// Labelled persona switch (design §1 judge path, §4 "Sessions and personas"). The persona comes
// from the authority's signed session: POST /api/session issues the HttpOnly cookie
// `__Host-spendwrit_session` and answers with the persona it signed; GET /api/session reads it
// back. The page never builds or reads the cookie itself. When the authority is not connected
// on a deployment (the /api forwarder answers 503), the switch still shows the chosen persona
// but labels it "unsigned": nothing can be submitted as that persona there.
// Every persona is a synthetic member of the fictional Juniper Bakery Co.
/* global document, sessionStorage, fetch */

export const PERSONAS = ["requester", "manager", "receiver", "owner", "solo-owner"];
const SAVED = "spendwrit.persona";

/** POST /api/session or /api/session/reset as JSON (same origin; the cookie is set by the response). */
export async function sessionRequest(api, path, body) {
  const init = { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
  return api(path, init);
}

const signedLine = (view) => `Session: signed by the authority for ${view.display_name ?? view.persona}. Sandbox run ${view.demo_run}.`;
const unsignedLine = (status) => (status === 503
  ? "Session: unsigned. The authority is not connected on this deployment, so nothing can be submitted as this persona here."
  : `Session: unsigned. The authority answered ${status}; nothing can be submitted as this persona until it signs one.`);

/**
 * Wire the switch. Returns { set(persona), reset() } for the guided demo. Later answers win
 * over earlier ones only if they belong to the latest request (no flicker on fast switching).
 */
export function mountPersonaSwitch({ doc = document, storage = sessionStorage, api = fetch } = {}) {
  const select = doc.querySelector('[data-testid="persona-switch"]');
  const current = doc.querySelector('[data-testid="persona-current"]');
  const line = doc.querySelector('[data-testid="persona-session"]');
  if (!select || !current) return null;
  let seq = 0;
  const remember = (persona) => { try { storage.setItem(SAVED, persona); } catch { /* storage blocked */ } };
  const showChoice = (persona, state) => {
    select.value = persona;
    current.textContent = persona;
    current.dataset.session = state;
    remember(persona);
  };
  const say = (text) => { if (line) line.textContent = text; };

  const apply = async (request, persona) => {
    const mine = ++seq;
    showChoice(persona, "pending");
    say("Session: asking the authority to sign this persona…");
    let res;
    try { res = await request(); } catch { res = null; }
    if (mine !== seq) return null;
    if (res && res.ok) {
      const view = await res.json().catch(() => null);
      if (mine !== seq) return null;
      if (view && PERSONAS.includes(view.persona)) {
        showChoice(view.persona, "signed");
        say(signedLine(view));
        return view;
      }
    }
    current.dataset.session = "unsigned";
    say(res ? unsignedLine(res.status) : "Session: unsigned. The authority could not be reached.");
    return null;
  };

  const set = (persona) => apply(() => sessionRequest(api, "/api/session", { persona }), persona);
  const reset = () => apply(() => sessionRequest(api, "/api/session/reset"), "requester")
    .then((view) => (view && view.persona !== "requester" ? set("requester") : view));

  select.addEventListener("change", () => { void set(select.value); });

  // Cold start: read the signed session; with none yet, ask for the saved (or first) persona.
  let saved = null;
  try { saved = storage.getItem(SAVED); } catch { /* storage blocked */ }
  const start = PERSONAS.includes(saved) ? saved : "requester";
  const first = ++seq;
  showChoice(start, "pending");
  const ready = (async () => {
    let res = null;
    try { res = await api("/api/session", { credentials: "same-origin" }); } catch { /* offline */ }
    if (first !== seq) return;
    if (res && res.ok) {
      const view = await res.json().catch(() => null);
      if (first !== seq) return;
      if (view && PERSONAS.includes(view.persona)) {
        showChoice(view.persona, "signed");
        say(signedLine(view));
        return;
      }
    }
    if (res && res.status === 401) {
      await set(start);
      return;
    }
    current.dataset.session = "unsigned";
    say(res ? unsignedLine(res.status) : "Session: unsigned. The authority could not be reached.");
  })();
  return { set, reset, ready };
}
