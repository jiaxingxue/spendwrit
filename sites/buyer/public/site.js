// SpendWrit Buyer Desk page script: the buyer-only parts, labelled persona switch
// (persona.js), guided demo (guided-demo.js), approver inbox (inbox.js) and purchase status
// (purchase.js), on top of the page core shared with the other origins (assistant.js: runtime
// boot, AI model settings with the network guard, and the UI test IDs of
// tests/e2e/SELECTORS.md for the runtime's chat).
// The page must keep working when the assistant fails to load.
/* global document, window */
import { addToday, startAssistant, tagChat } from "./assistant.js";
import { guardSuppliers } from "./consent/supplier-guard.js";
import { mountGuidedDemo } from "./guided-demo.js";
import { mountInbox } from "./inbox.js";
import { mountPersonaSwitch } from "./persona.js";
import { mountPurchases } from "./purchase.js";

export { startAssistant, tagChat };

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // The banner, persona switch, inbox, purchase status and guided demo work even if the assistant
  // fails to load.
  const purchases = mountPurchases();
  const inbox = mountInbox({ onDecided: () => void purchases?.refresh() });
  const persona = mountPersonaSwitch({ onSigned: (view) => { void purchases?.setPersona(view); void inbox?.setPersona(view); } });
  mountGuidedDemo({ persona, inbox, purchases });
  const engine = await startAssistant();
  // Fixed checks on what suppliers are asked and what comes back (src/consent/supplier-guard.js).
  if (engine) guardSuppliers(engine, { onSession: (session) => addToday(session.network) });
}
