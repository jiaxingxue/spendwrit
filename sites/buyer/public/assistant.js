// SpendWrit page core, shared by the Buyer Desk and the four other origins (Supplier A/B/C
// storefronts and the Verifier; sites/shared/origin-build.mjs copies it next to their page
// script): runtime boot, the network guard, AI model settings (BYOK straight from the
// browser, ./settings.js) and the UI test IDs of tests/e2e/SELECTORS.md for the runtime's
// chat. The runtime itself (runtime/, built from the protected sites/buyer/runtime/vendor/)
// is not changed here: its patched confirmation dialog already carries the write-confirm-*
// test IDs. The page must keep working when the assistant fails to load.
// Buyer-only parts (persona switch, guided demo) stay in the Buyer Desk's site.js.
/* global document, window, MutationObserver, console, URL */
import { guardNetwork, mountSettings } from "./settings.js";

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

/** One sentence with the visitor's own calendar date, for the agents. */
export function todayText(now = new Date()) {
  const two = (n) => String(n).padStart(2, "0");
  const iso = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const long = now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return `Today's date is ${long} (${iso}).`;
}

/**
 * Tell every agent of a network today's date. The runtime reads an agent's instructions with
 * getAgentSpec at each call, so the date is right in a tab that stays open past midnight. The
 * published network file stays the same for everyone, and the runtime is not changed.
 */
export function addToday(network, now = () => new Date()) {
  const getAgentSpec = network.getAgentSpec.bind(network);
  network.getAgentSpec = (name) => {
    const spec = getAgentSpec(name);
    return spec?.instructions ? { ...spec, instructions: `${spec.instructions.trimEnd()}\n\n${todayText(now())}` } : spec;
  };
  return network;
}

/**
 * Boot the runtime into #agent-app. `siteRouter` is for a site with no default model (BYOK
 * only): the settings suggest the router its manifest names (see ./settings.js). `onReady` gets
 * { engine, trace, siteOrigin } once the runtime runs (the Buyer Desk's activity list).
 */
export async function startAssistant({ siteRouter = false, onReady = () => {} } = {}) {
  const status = document.querySelector("#assistant-status");
  const siteBase = new URL("./", import.meta.url).href;
  const siteOrigin = new URL(siteBase).origin;
  let engine = null;
  // Before the runtime loads: no request to a SpendWrit origin may carry a credential or the key.
  guardNetwork(window, { siteOrigin, getKey: () => engine?.byokKey || "" });
  let resolveReady;
  mountSettings(document, { siteOrigin, siteRouter, ready: new Promise((ok) => { resolveReady = ok; }) });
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
    addToday(engine.top.network);
    onReady({ engine, trace: booted.trace, siteOrigin });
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
