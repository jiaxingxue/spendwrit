// SpendWrit Buyer Desk page script: labelled persona switch (persona.js), guided demo
// (guided-demo.js), approver inbox (inbox.js), purchase status (purchase.js), runtime boot and the
// UI test IDs of tests/e2e/SELECTORS.md for the runtime's chat. The runtime itself
// (runtime/, built from the protected sites/buyer/runtime/vendor/) is not changed here:
// its patched confirmation dialog already carries the write-confirm-* test IDs.
// The page must keep working when the assistant fails to load.
// AI model settings (BYOK straight from the browser) and the activity panel: ./settings.js.
/* global document, window, MutationObserver, console, URL */
import { mountGuidedDemo } from "./guided-demo.js";
import { mountInbox } from "./inbox.js";
import { mountPersonaSwitch } from "./persona.js";
import { mountPurchases } from "./purchase.js";
import { guardNetwork, mountActivity, mountSettings } from "./settings.js";

/** Give the runtime's chat controls and replies the SELECTORS.md test IDs. */
export function tagChat(root) {
  const input = root.querySelector("#ns-input");
  const send = root.querySelector("#ns-send");
  if (input) input.dataset.testid = "chat-input";
  if (send) send.dataset.testid = "chat-send";
  const msgs = root.querySelector("#ns-msgs");
  if (!msgs) return;
  // The runtime's first bot bubble is its welcome line; later plain bot bubbles are replies
  // ("⚠️ ..." ones are errors). Status lines, consent cards and notes are not replies.
  const skip = ["ns-turn-status", "ns-consent", "ns-linker", "ns-private-note", "ns-action-window"];
  const welcome = msgs.querySelector(".ns-msg.bot");
  const classify = (el) => {
    if (!(el instanceof window.HTMLElement) || el === welcome || el.dataset.testid) return;
    if (!el.classList.contains("ns-msg") || !el.classList.contains("bot")) return;
    if (skip.some((c) => el.classList.contains(c))) return;
    el.dataset.testid = el.textContent.startsWith("⚠️") ? "chat-error" : "chat-message-assistant";
  };
  new MutationObserver((records) => {
    for (const r of records) r.addedNodes.forEach(classify);
  }).observe(msgs, { childList: true });
}

export async function startAssistant() {
  const status = document.querySelector("#assistant-status");
  const siteBase = new URL("./", import.meta.url).href;
  const siteOrigin = new URL(siteBase).origin;
  let engine = null;
  // Before the runtime loads: no request to a SpendWrit origin may carry a credential or the key.
  guardNetwork(window, { siteOrigin, getKey: () => engine?.byokKey || "" });
  let resolveReady;
  mountSettings(document, { siteOrigin, ready: new Promise((ok) => { resolveReady = ok; }) });
  try {
    const { boot } = await import("./runtime/index.js");
    const [{ selectTopRouter }, { LlmClient }, { API_KEY_PROVIDERS }, { normalizeModelName }] = await Promise.all([
      import("./runtime/engine.js"), import("./runtime/llm.js"), import("./runtime/ui.js"), import("./runtime/model.js"),
    ]);
    const booted = await boot("#agent-app", {
      originUrl: siteBase,
      sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
    });
    engine = booted.engine;
    mountActivity(document, booted.trace, siteOrigin);
    resolveReady({ engine, runtime: { selectTopRouter, LlmClient, normalizeModelName, providers: API_KEY_PROVIDERS } });
    tagChat(document.querySelector("#agent-app"));
    status.textContent = "Assistant connected. Actions that change something ask you first.";
    return booted.engine;
  } catch (error) {
    resolveReady(null);
    status.textContent = "The assistant could not load. The rest of the page still works.";
    console.error("Assistant startup failed", error);
    return null;
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // The banner, persona switch, inbox, purchase status and guided demo work even if the assistant
  // fails to load. The other origins have none of these elements, so nothing is mounted there.
  const purchases = mountPurchases();
  const inbox = mountInbox({ onDecided: () => void purchases?.refresh() });
  const persona = mountPersonaSwitch({ onSigned: (view) => { void purchases?.setPersona(view); void inbox?.setPersona(view); } });
  mountGuidedDemo({ persona, inbox, purchases });
  await startAssistant();
}
