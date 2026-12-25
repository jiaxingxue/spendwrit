// SpendWrit consent card (design §3 Peers row, spec MVP Profile 0.3 §3.2: consent before
// each contact with another origin). Plugged into the runtime as engine.onConsent, so the
// runtime asks here before it fetches a peer's manifest or network; nothing is sent until
// the visitor approves. Protected path (.github/protected-paths.txt). The build copies this
// folder to public/consent/. Plain DOM, no innerHTML (the page enforces Trusted Types).
/* global document */

/**
 * Show one consent card and wait for the visitor's answer.
 *
 * :param container: Element the card is added to.
 * :param info: The runtime's consent request: { peerLabel, peerOrigin (host), requestText, kind }.
 * :param onDecision: Optional callback ({ peerOrigin, peerLabel, decision }) for the activity panel.
 * :return: Promise of "allow" or "decline" (the runtime's answers).
 */
export function askConsent(container, info, onDecision = () => {}, doc = document) {
  return new Promise((resolve) => {
    const card = doc.createElement("section");
    card.className = "consent-card";
    card.dataset.testid = "consent-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", `Consent to contact ${info.peerOrigin}`);
    const title = doc.createElement("p");
    title.className = "consent-title";
    title.textContent = `Contact ${info.peerLabel || info.peerOrigin} for you?`;
    const where = doc.createElement("p");
    where.textContent = `Destination: ${info.peerOrigin}. It loads that site's published agent files and runs them in this browser, on your model router. No key is sent to it.`;
    const why = doc.createElement("p");
    why.className = "consent-purpose";
    why.textContent = `Purpose: ${String(info.requestText || "answer your question").slice(0, 200)}`;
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
    approve.focus?.();
  });
}
