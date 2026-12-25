// SpendWrit Conformance lab page (/lab, design §3.1): wires the buttons of lab.html to the
// checks in lab-checks.js, run on the pinned runtime (runtime/, a build copy of the protected
// runtime/vendor/). The consent card is the protected src/consent/ module (build copy in
// consent/). Model calls use the same router as the Buyer Desk chat: the site's default, or
// the visitor's own router from the AI model settings (settings.js, the same panel and tab
// storage as the Buyer Desk), read as boot() does. Each check builds a fresh engine from that
// storage, so the settings panel here only stores and deletes the setup.
/* global document, window, fetch, URL, Blob, console */
import { Engine, manifestAllowsPeer, selectTopRouter } from "./runtime/engine.js";
import { LlmClient } from "./runtime/llm.js";
import { API_KEY_PROVIDERS } from "./runtime/ui.js";
import { normalizeModelName } from "./runtime/model.js";
import { guardNetwork, mountSettings } from "./settings.js";
import { TraceBus } from "./runtime/trace.js";
import { RemoteRegistry, fetchManifest, fetchText } from "./runtime/remote.js";
import { consumeRemoteBudget, dispatchToolCall } from "./runtime/runner.js";
import { getSelectedByokProfile, loadTabByokSetup } from "./runtime/byok.js";
import { askConsent } from "./consent/consent-card.js";
import { mountActivityPanel } from "./activity.js";
import { PRIVATE_CONTEXT, check1, check2, check3, check4, check5, check6, check7, networkLog, resourceEntries, runErrorCase } from "./lab-checks.js";

const $ = (sel) => document.querySelector(sel);
const base = new URL("./", import.meta.url).href.replace(/\/$/, "");
const trace = new TraceBus();
let activeKey = "";
const redact = (s) => (activeKey && activeKey.length >= 4 ? String(s).split(activeKey).join("<key redacted>") : String(s));

/** A fresh engine on the router the chat would use now (saved settings may have changed). */
function runtime() {
  const setup = loadTabByokSetup(getSelectedByokProfile());
  activeKey = setup.key || "";
  const engine = new Engine({
    originUrl: base, trace, sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", `${base}/`).href,
    byokKey: setup.key, routerOverride: setup.router, modelOverride: setup.model,
  });
  engine.onConsent = (info) => askConsent($("#lab-consent"), info, (d) => trace.note("lab_consent", d));
  return { engine, RemoteRegistry, dispatchToolCall, consumeRemoteBudget, manifestAllowsPeer, fetchManifest, fetchText };
}

function show(out, result, attrs = {}) {
  out.textContent = redact(result.text);
  out.dataset.status = result.status;
  for (const [k, v] of Object.entries(attrs)) out.dataset[k] = v;
}

const CHECKS = {
  1: (rt) => check1(rt, base), 2: check2, 3: check3, 4: check4,
  5: (rt) => check5(rt, () => resourceEntries().map((e) => e.name)), 6: check6, 7: (rt) => check7(rt, base),
};

// A click while the same check is still running (for example waiting on its consent card)
// does not start a second run; the button stays enabled so the visitor is never stuck.
const running = new Set();

async function runCheck(n, button) {
  if (running.has(`check-${n}`)) return;
  running.add(`check-${n}`);
  const out = $(`[data-testid="lab-result-${n}"]`);
  button.setAttribute("aria-busy", "true");
  out.dataset.status = "running";
  out.textContent = "Running…";
  try {
    const result = await CHECKS[n](runtime());
    show(out, result);
    for (const [kind, r] of result.cases || []) showError(kind, r);
  } catch (err) {
    show(out, { status: "fail", text: `Check ${n} failed: ${err?.message || err}` });
    trace.note("lab_error", { reason: `check ${n}`, message: String(err?.message || err) });
  } finally {
    running.delete(`check-${n}`);
    button.removeAttribute("aria-busy");
  }
}

function showError(kind, result) {
  show($(`[data-testid="lab-error-output-${kind}"]`), result, { reason: kind, code: result.code || "" });
  if (result.status === "error") trace.note("lab_error", { reason: kind, message: result.text });
}

async function runError(kind, button) {
  if (running.has(kind)) return;
  running.add(kind);
  const out = $(`[data-testid="lab-error-output-${kind}"]`);
  button.setAttribute("aria-busy", "true");
  out.dataset.status = "running";
  out.textContent = "Running…";
  try {
    showError(kind, await runErrorCase(kind, runtime(), base));
  } catch (err) {
    showError(kind, { status: "fail", text: `The ${kind} case could not run: ${err?.message || err}` });
  } finally {
    running.delete(kind);
    button.removeAttribute("aria-busy");
  }
}

function exportLog() {
  const log = networkLog(trace, resourceEntries(), redact);
  const url = URL.createObjectURL(new Blob([JSON.stringify(log, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `spendwrit-lab-network-log-${Date.now()}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** What mountSettings waits for: a stand-in engine with the site manifest (checks read the stored setup). */
async function settingsReady() {
  const res = await fetch(`${base}/agent-manifest.json`, { credentials: "omit" });
  if (!res.ok) throw new Error(`agent-manifest.json: HTTP ${res.status}`);
  const setup = loadTabByokSetup(getSelectedByokProfile());
  const engine = { top: { manifest: await res.json() }, trace, byokKey: "", routerOverride: "", modelOverride: "", publisherFundedLLM: false };
  const runtime = { selectTopRouter, LlmClient, normalizeModelName, providers: API_KEY_PROVIDERS };
  applySetupIfAny(engine, setup, runtime);
  return { engine, runtime };
}

function applySetupIfAny(engine, setup, runtime) {
  if (!setup?.key || !setup?.router) return;
  engine.byokKey = setup.key;
  engine.routerOverride = setup.router;
  engine.modelOverride = setup.model || "";
  const selected = runtime.selectTopRouter(engine.top.manifest, engine.routerOverride, engine.byokKey, engine.modelOverride);
  engine.publisherFundedLLM = selected.publisherFunded === true;
  engine.top.llm = { baseUrl: selected.baseUrl };
}

function start() {
  const siteOrigin = new URL(base).origin;
  // No request to a SpendWrit origin may carry a credential header or the key (as on the Buyer Desk).
  guardNetwork(window, { siteOrigin, getKey: () => activeKey || loadTabByokSetup(getSelectedByokProfile()).key || "" });
  mountSettings(document, { siteOrigin, ready: settingsReady() });
  $('[data-testid="lab-private-context-6"]').textContent = JSON.stringify(PRIVATE_CONTEXT, null, 2);
  mountActivityPanel($('[data-testid="activity-panel"]'), trace, redact);
  for (const b of document.querySelectorAll("button[data-check]")) b.addEventListener("click", () => runCheck(b.dataset.check, b));
  for (const b of document.querySelectorAll("button[data-error]")) b.addEventListener("click", () => runError(b.dataset.error, b));
  $('[data-testid="lab-network-log-export"]').addEventListener("click", exportLog);
  $("#lab-status").textContent = "Lab ready. Every check runs in this browser; peer checks ask you first.";
}

try {
  start();
} catch (error) {
  $("#lab-status").textContent = "The lab could not load.";
  console.error("Lab startup failed", error);
}
