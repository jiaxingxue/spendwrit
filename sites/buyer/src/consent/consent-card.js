// SpendWrit consent card (design §3 Peers row, spec MVP Profile 0.3 §3.2: consent before
// each contact with another origin). Plugged into the runtime as engine.onConsent, so the
// runtime asks here before it fetches a peer's manifest or network; nothing is sent until
// the visitor approves. Protected path (.github/protected-paths.txt). The build copies this
// folder to public/consent/. Plain DOM, no innerHTML (the page enforces Trusted Types).
/* global document */

const PURPOSE_CHARS = 200;

/** What approving does, by the runtime's consent kind ("network" peer load, or a third-party "mcp" discover/call). */
function whatHappens(info) {
  if (info.kind === "mcp" && info.phase === "discover") return "It asks that MCP server which tools it offers (tools/list); nothing from your conversation is sent.";
  if (info.kind === "mcp") return "It sends the request below to that site's MCP tool, and that site receives it.";
  return "It loads that site's published agent files and runs them in this browser, on your model router.";
}

/** The request line: for an MCP call it is the payload that is sent, so say when it is shortened here. */
function purpose(info) {
  const text = String(info.requestText || (info.kind === "mcp" ? "" : "answer your question"));
  const shown = text.slice(0, PURPOSE_CHARS);
  const more = text.length > PURPOSE_CHARS ? " … (shortened here; the whole request is sent)" : "";
  if (info.kind === "mcp" && info.phase !== "discover") return `Request sent: ${shown}${more}`;
  return `Purpose: ${shown}${text.length > PURPOSE_CHARS ? " …" : ""}`;
}

/**
 * Show one consent card and wait for the visitor's answer.
 *
 * :param container: Element the card is added to.
 * :param info: The runtime's consent request: { peerLabel, peerOrigin (host), requestText, kind ("network" | "mcp"), phase (mcp: "discover" | "call") }.
 * :param onDecision: Optional callback ({ peerOrigin, peerLabel, decision }) for the activity panel.
 * :return: Promise of "allow" or "decline" (the runtime's answers).
 */
export function askConsent(container, info, onDecision = () => {}, doc = document) {
  return new Promise((resolve) => {
    const card = doc.createElement("section");
    card.className = "consent-card";
    card.dataset.testid = "consent-card";
    card.setAttribute("role", "dialog");
    card.tabIndex = -1;
    card.setAttribute("aria-label", `Consent to contact ${info.peerOrigin}`);
    const title = doc.createElement("p");
    title.className = "consent-title";
    title.textContent = `Contact ${info.peerLabel || info.peerOrigin} for you?`;
    const where = doc.createElement("p");
    where.textContent = `Destination: ${info.peerOrigin}. ${whatHappens(info)} No key is sent to it.`;
    const why = doc.createElement("p");
    why.className = "consent-purpose";
    why.textContent = purpose(info);
    const actions = doc.createElement("div");
    actions.className = "consent-actions";
    const approve = doc.createElement("button");
    approve.type = "button";
    approve.dataset.testid = "consent-approve";
    approve.textContent = "Allow this once";
    const deny = doc.createElement("button");
    deny.type = "button";
    deny.dataset.testid = "consent-deny";
    deny.textContent = "Don't contact";
    actions.append(approve, deny);
    card.append(title, where, why, actions);
    const done = (decision) => {
      actions.replaceChildren(Object.assign(doc.createElement("p"), { textContent: decision === "allow" ? "Allowed once." : "Declined: nothing was sent." }));
      card.dataset.decision = decision;
      onDecision({ peerOrigin: info.peerOrigin, peerLabel: info.peerLabel, decision });
      resolve(decision);
    };
    approve.addEventListener("click", () => done("allow"), { once: true });
    deny.addEventListener("click", () => done("decline"), { once: true });
    container.append(card);
    // Focus the card, never "Allow this once": a stray Enter or Space must not approve a contact.
    card.focus?.();
  });
}
