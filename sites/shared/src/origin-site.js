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
/* global document, window */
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

if (typeof window !== "undefined" && typeof document !== "undefined") {
  drawSettingsPanel(document);
  await startAssistant({ siteRouter: true });
}
