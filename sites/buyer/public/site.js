// SpendWrit Buyer Desk page script: the buyer-only parts, labelled persona switch
// (persona.js), guided demo (guided-demo.js), approver inbox (inbox.js), purchase status
// (purchase.js), activity list (activity-log.js) and agents row (agents-row.js), on top of the page core shared with the other origins (assistant.js: runtime
// boot, AI model settings with the network guard, and the UI test IDs of
// tests/e2e/SELECTORS.md for the runtime's chat).
// The page must keep working when the assistant fails to load.
/* global document, window */
import { mountActivityLog } from "./activity-log.js";
import { mountAgentsRow } from "./agents-row.js";
import { addToday, startAssistant, tagChat } from "./assistant.js";
import { guardSuppliers } from "./consent/supplier-guard.js";
import { mountGuidedDemo } from "./guided-demo.js";
import { mountInbox } from "./inbox.js";
import { mountPersonaSwitch } from "./persona.js";
import { decisionKey, mountPurchases } from "./purchase.js";

export { startAssistant, tagChat };

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // The banner, persona switch, inbox, purchase status and guided demo work even if the assistant
  // fails to load.
  const activity = mountActivityLog();
  let inbox = null; // the purchases report before it is there
  let demo = null;
  const purchases = mountPurchases({ onNews: (row) => activity?.note(row), onOwnerWaits: (yes) => inbox?.ownerWaits(yes), onChange: () => demo?.purchasesChanged() });
  inbox = mountInbox({
    onDecided: (state, request_id) => {
      activity?.add({ key: decisionKey(request_id), who: "You", what: "Decided in the approver inbox", result: state === "approved" ? "Approved" : "Denied", tone: state === "approved" ? "good" : "warn" });
      void purchases?.refresh();
    },
  });
  const persona = mountPersonaSwitch({ onSigned: (view) => { void purchases?.setPersona(view); void inbox?.setPersona(view); } });
  demo = mountGuidedDemo({ persona, inbox, purchases });
  // The example requests under the chat fill its box. They never send.
  for (const example of document.querySelectorAll("[data-example]")) {
    example.addEventListener("click", () => {
      const input = document.querySelector('[data-testid="chat-input"]');
      if (!input) return;
      input.value = example.textContent;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      input.focus();
    });
  }
  const agents = mountAgentsRow();
  const engine = await startAssistant({ onReady: (runtime) => { activity?.follow(runtime); agents?.follow(runtime); } });
  // Fixed checks on what suppliers are asked and what comes back (src/consent/supplier-guard.js).
  if (engine) guardSuppliers(engine, { onSession: (session) => { addToday(session.network); agents?.addSession(session); } });
}
