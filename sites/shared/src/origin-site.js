// Page script of the four other SpendWrit origins (Supplier A/B/C storefronts and the
// Verifier). sites/shared/origin-build.mjs copies it to each origin's public/site.js, next to
// the Buyer Desk's page core (assistant.js) and AI model settings (settings.js).
//
// Unlike the Buyer Desk: no persona switch, no guided demo, no activity panel, no default
// model (no /llm route, no budget). The chat runs only on a visitor's own key, on the router
// the visitor saves; the router field starts with the one the site's manifest names
// (OpenRouter for Supplier A, C and the Verifier, Otari for Supplier B). The key goes from
// this browser straight to that router, never to a SpendWrit origin: settings.js refuses a
// SpendWrit router and guards every request to a SpendWrit host (spec MVP Profile 0.3 §4;
// design §3 BYOK row).
//
// The settings panel is drawn here, with the Buyer Desk's markup and test IDs, so index.html
// stays free of form fields. The runtime's own settings panel stays hidden and unused
// (index.html), since it would keep keys in localStorage.
// The page must keep working when the assistant fails to load.
/* global document, window, console */
import { startAssistant } from "./assistant.js";

/** One element with attributes and, optionally, text. */
function el(doc, tag, attrs = {}, text = "") {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text) node.textContent = text;
  return node;
}

/**
 * Draw the AI model settings panel (the Buyer Desk's index.html markup) just before
 * #agent-app. Does nothing when the page already has one or has no #agent-app.
 */
export function drawSettingsPanel(doc) {
  const app = doc.querySelector("#agent-app");
  if (!app || doc.querySelector("#byok-panel")) return null;
  const section = el(doc, "section", { class: "byok", "aria-labelledby": "byok-heading" });
  const open = el(doc, "button", { type: "button", class: "settings-open", "data-testid": "settings-open", "aria-expanded": "false", "aria-controls": "byok-panel" }, "⚙ AI model settings");
  const panel = el(doc, "div", { id: "byok-panel", class: "byok-panel" });
  panel.hidden = true;
  const intro = el(doc, "p", {}, "Any OpenAI-compatible router, or Anthropic. This site has no default model, so the chat needs your own key. Your browser sends your key ");
  intro.append(el(doc, "strong", {}, "straight to the router you enter"), "; it is never sent to SpendWrit. It is kept only in this tab (until you close it or select Delete saved settings), never in cookies or permanent storage.");
  const field = (id, label, attrs) => [el(doc, "label", { for: id }, label), el(doc, "input", { id, "data-testid": id, autocomplete: "off", spellcheck: "false", ...attrs })];
  const buttons = el(doc, "div", { class: "byok-buttons" });
  buttons.append(
    el(doc, "button", { type: "button", "data-testid": "byok-save" }, "Save and use my key"),
    el(doc, "button", { type: "button", class: "ghost", "data-testid": "byok-delete" }, "Delete saved settings"),
  );
  panel.append(
    el(doc, "h3", { id: "byok-heading" }, "AI model settings: use your own key"),
    intro,
    el(doc, "div", { id: "byok-presets", class: "byok-presets", role: "group", "aria-label": "Presets" }),
    ...field("byok-router-url", "Router base URL", { type: "url", inputmode: "url", placeholder: "https://openrouter.ai/api/v1" }),
    ...field("byok-model", "Model", { type: "text", placeholder: "A model your router supports" }),
    ...field("byok-key", "API key", { type: "password", placeholder: "Paste your key" }),
    buttons,
    el(doc, "p", { id: "byok-status", class: "note", role: "status", "aria-live": "polite" }),
  );
  section.append(open, panel);
  app.before(section);
  return section;
}

// The runtime's own setup text points at its stock panel, which is hidden here: its Connect
// buttons, "Save and start", and a key "saved in this browser" (that panel's localStorage
// profile). On these pages the key field is in ⚙ AI model settings above the chat, and the key
// is kept only in this tab's sessionStorage (design v3 §4 Browser hardening). So the page
// replaces that text in the welcome line, the error bubbles and tooltips.
// The vendored runtime is not changed.
export const NO_KEY_TEXT = "This site has no default model, so the chat needs your own AI provider key. "
  + "Select ⚙ AI model settings above the chat, check the router and model, paste your key into the API key field "
  + "and select Save and use my key. Your key is kept only in this tab's session storage until you close the tab "
  + "or select Delete saved settings, and goes from this browser straight to your router, never to SpendWrit.";
export const NO_MODEL_TEXT = "The chat needs a model. In ⚙ AI model settings above the chat, enter a model your "
  + "router supports in the Model field and select Save and use my key.";

/** Text that names the hidden stock panel's controls or its storage. */
const STOCK_TEXT = /Save and start|saved in this browser|stays in this browser|Connect with (Otari|OpenRouter)|AI provider key is required|connect an AI provider|add an AI provider key/;
const MODEL_TEXT = /model name before|A model is required|Model field|Your model is ready/;
const KEY_MISSING = /key is required|API key field|AI provider key|Paste your key/;

/**
 * The page's text for a runtime setup message, or null when the text needs no change. Keeps a
 * "⚠️ " error prefix and, in the welcome line, the network title before "To start,".
 * `kind` is "key" or "model": the settings field the visitor needs next.
 */
export function pageSetupText(text) {
  const s = String(text ?? "");
  if (!STOCK_TEXT.test(s)) return null;
  const warn = s.startsWith("⚠️") ? "⚠️ " : "";
  const at = s.indexOf("To start,");
  const lead = !warn && at > 0 ? s.slice(0, at) : "";
  const body = warn ? s.slice(warn.length) : s.slice(lead.length);
  const kind = MODEL_TEXT.test(body) && !KEY_MISSING.test(body) ? "model" : "key";
  return { text: `${lead}${warn}${kind === "model" ? NO_MODEL_TEXT : NO_KEY_TEXT}`, kind };
}

/**
 * Show the page's setup text in place of the runtime's in #agent-app: now in the welcome line
 * (the first bot bubble) and tooltips, and in every later "⚠️" error bubble; model replies are
 * left alone. An error also opens the AI model settings panel and focuses the field the
 * visitor needs (the runtime focuses its own, hidden one).
 */
export function fixSetupText(doc) {
  const root = doc.querySelector("#agent-app");
  const msgs = root?.querySelector("#ns-msgs");
  if (!root || !msgs) return null;
  const fix = (node) => {
    const t = pageSetupText(node.textContent);
    if (t) node.textContent = t.text;
    return t;
  };
  const welcome = msgs.querySelector(".ns-msg.bot");
  if (welcome) fix(welcome);
  for (const badge of root.querySelectorAll("[title]")) {
    const t = pageSetupText(badge.getAttribute("title"));
    if (t) badge.setAttribute("title", t.text);
  }
  const openSettings = (kind) => {
    const panel = doc.querySelector("#byok-panel");
    if (panel?.hidden) doc.querySelector('[data-testid="settings-open"]')?.click();
    doc.querySelector(`[data-testid="${kind === "model" ? "byok-model" : "byok-key"}"]`)?.focus();
  };
  const observer = new window.MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((node) => {
        if (!node?.classList?.contains("ns-msg") || !node.classList.contains("bot")) return;
        if (!node.textContent.startsWith("⚠️")) return;
        const t = fix(node);
        if (t) openSettings(t.kind);
      });
    }
  });
  observer.observe(msgs, { childList: true });
  return observer;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // The Verifier's receipt checker, which works even if the assistant fails to load.
  if (document.querySelector("#verify")) import("./verify.js").catch((error) => console.error("The checker could not load", error));
  drawSettingsPanel(document);
  if (await startAssistant({ siteRouter: true })) fixSetupText(document);
}
