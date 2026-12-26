// SpendWrit Buyer Desk page script: the buyer-only parts, labelled persona switch
// (persona.js), guided demo (guided-demo.js), approver inbox (inbox.js), purchase status
// (purchase.js) and activity list (activity-log.js), on top of the page core shared with the other origins (assistant.js: runtime
// boot, AI model settings with the network guard, and the UI test IDs of
// tests/e2e/SELECTORS.md for the runtime's chat).
// The page must keep working when the assistant fails to load.
/* global document, window */
import { mountActivityLog } from "./activity-log.js";
import { startAssistant, tagChat } from "./assistant.js";
import { mountGuidedDemo } from "./guided-demo.js";
import { mountInbox } from "./inbox.js";
import { mountPersonaSwitch } from "./persona.js";
import { mountPurchases } from "./purchase.js";

export { startAssistant, tagChat };

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // The banner, persona switch, inbox, purchase status and guided demo work even if the assistant
  // fails to load.
  const purchases = mountPurchases();
  const activity = mountActivityLog();
  const inbox = mountInbox({
    onDecided: (state) => {
      activity?.add({ who: "You", what: "Decided in the approver inbox", result: state === "approved" ? "Approved" : "Denied", tone: state === "approved" ? "good" : "warn" });
      void purchases?.refresh();
    },
  });
  const persona = mountPersonaSwitch({ onSigned: (view) => { void purchases?.setPersona(view); void inbox?.setPersona(view); } });
  mountGuidedDemo({ persona, inbox, purchases });
  await startAssistant({ onReady: (runtime) => activity?.follow(runtime) });
}
