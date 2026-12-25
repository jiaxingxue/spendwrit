// SpendWrit Buyer Desk: "AI model settings" (BYOK) and the activity panel's model-call lines.
//
// A visitor's own key goes from this browser straight to the router they enter (any
// OpenAI-compatible base URL, or Anthropic's OpenAI-compatible endpoint); it never reaches a
// SpendWrit origin (spec MVP Profile 0.3 §4; design §3 BYOK row; organisers' FAQ 18 Dec).
// - Kept in this page's memory and this tab's sessionStorage only (the runtime's tab slots,
//   so a reload keeps it); never in localStorage, cookies, IndexedDB or the URL. "Delete
//   saved settings" also removes anything the stock runtime panel may have stored earlier.
// - A router on any SpendWrit origin (or this page's origin) is refused, and a network guard
//   refuses any request to a SpendWrit origin that carries a credential header or the key.
// - The activity panel names the router of each model call, never the key.
// The runtime (runtime/, protected) is not changed: this module sets the engine's router the
// same way the runtime's boot does, with the runtime's own selectTopRouter and LlmClient.
/* global window, sessionStorage, localStorage, AbortSignal, URL, URLSearchParams, FormData, Blob, Request, TextDecoder */

/**
 * Hosts of the five SpendWrit sites (compared after hostKey: lowercase, no trailing dot, no
 * port), anchored at both ends: the production Pages projects spendwrit-<site>.pages.dev, the
 * preview projects spendwrit-pv-<site>.pages.dev (.github/deploy/targets.json `previewProject`,
 * in the preview account), and one subdomain label of either (pr-<N>.… previews, <hash>.…
 * deployments).
 */
export const SPENDWRIT_HOST = /^(?:[a-z0-9-]+\.)?spendwrit-(?:pv-)?(?:buyer|supplier-a|supplier-b|supplier-c|verifier)\.pages\.dev$/i;

/** Headers that carry a credential; none may go to a SpendWrit origin. */
export const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "api-key", "anthropic-api-key", "openai-api-key", "x-goog-api-key"];

/** BYOK presets (design §3: Otari, OpenRouter, OpenAI, Anthropic). Anthropic uses its OpenAI-compatible endpoint. */
export const PRESET_NAMES = ["Otari", "OpenRouter", "OpenAI", "Anthropic"];

/** The runtime's sessionStorage slots for the setup applied in a tab (runtime/byok.js). */
const TAB_ITEMS = ["nsweb-byok-router", "nsweb-byok-model", "nsweb-byok-tab-key", "nsweb-byok-key"];
/** What the stock runtime panel may have saved persistently (runtime/byok.js). */
const STORED_PROFILES = "nsweb-byok-profiles-v1";
const PROFILE_COOKIE = "nsweb_byok_profiles_v1";

/**
 * A host as compared against SpendWrit's: the URL parser's hostname (already lowercased,
 * percent-decoded and IDNA/punycode-mapped, so "SPENDWRIT-buyer．pages．dev", with
 * full-width dots, is the same lowercase ASCII host as the plain spelling), with any
 * trailing dots of the fully qualified form removed.
 * The port is not part of it, so every port of a SpendWrit host counts as SpendWrit.
 */
export function hostKey(hostname) {
  return String(hostname || "").toLowerCase().replace(/\.+$/, "");
}

/** True when `url` is on this page's host or any SpendWrit host (any scheme or port). */
export function isOurs(url, siteOrigin) {
  let u, site;
  try { u = new URL(url, siteOrigin); site = new URL(siteOrigin); } catch { return true; } // unparseable: treat as ours, fail closed
  const host = hostKey(u.hostname);
  return !host || host === hostKey(site.hostname) || SPENDWRIT_HOST.test(host);
}

/** Why `value` can't be a BYOK router, or "" when it can. */
export function routerProblem(value, siteOrigin) {
  const text = String(value || "").trim();
  if (!text) return "Enter your router's base URL, for example https://openrouter.ai/api/v1.";
  let u;
  try { u = new URL(text); } catch { return "The router URL is not a full URL. It should start with https://."; }
  if (u.protocol !== "https:") return "The router URL must start with https://.";
  if (u.username || u.password) return "Remove the user name or password from the router URL; put the key in the API key field.";
  if (u.search || u.hash) return "The router URL must not have a ? query or # part. Keys never go in a URL.";
  if (isOurs(u.href, siteOrigin)) return "That is a SpendWrit address. Your key is only ever sent to your own router, never to SpendWrit. Enter your provider's or router's URL.";
  return "";
}

/** Strip a trailing slash and /chat/completions, so a pasted endpoint URL also works as a base URL. */
export function normalizeRouter(value) {
  return String(value || "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
}

/** [name, value] pairs of a Headers object, an array of pairs or a plain record; names lowercased. */
const headerPairs = (headers) => {
  if (!headers) return [];
  const pairs = Array.isArray(headers) ? headers : typeof headers.entries === "function" ? [...headers.entries()] : Object.entries(headers);
  return pairs.map(([k, v]) => [String(k).toLowerCase(), String(v)]);
};

/** Why a request must not be sent (credential or key to a SpendWrit origin), or "". */
export function leakReason(url, { headers, body } = {}, { siteOrigin, key }) {
  if (!isOurs(url, siteOrigin)) return "";
  const pairs = headerPairs(headers);
  const credential = pairs.map(([h]) => h).find((h) => CREDENTIAL_HEADERS.includes(h));
  if (credential) return `a ${credential} header`;
  if (key && key.length >= 8) {
    const carrier = pairs.find(([, v]) => v.includes(key));
    if (carrier) return `the model key in a ${carrier[0]} header`;
    if (String(url).includes(key) || String(url).includes(encodeURIComponent(key))) return "the model key in the URL";
    if (bodyText(body).includes(key)) return "the model key in the body";
  }
  return "";
}

/**
 * The text of a request body, as far as it can be read without consuming it: strings,
 * URLSearchParams, FormData string fields, ArrayBuffer and typed-array bytes (as UTF-8) and,
 * when `allowAsync`, Blobs. Anything else gives "".
 */
export function bodyText(body) {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return `${body.toString()}\n${[...body.values()].join("\n")}`;
  if (typeof FormData !== "undefined" && body instanceof FormData) return [...body.values()].filter((v) => typeof v === "string").join("\n");
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  return "";
}

const blocked = (url, siteOrigin, reason) => new TypeError(`Blocked: a request to ${new URL(url, siteOrigin).host} carried ${reason}. SpendWrit never receives model keys.`);

/**
 * Wrap fetch, sendBeacon and XMLHttpRequest: refuse any request to a SpendWrit host that
 * carries a credential header or the key. Defence in depth: the key is only ever handed to
 * the runtime's LLM client for the visitor's own router.
 */
export function guardNetwork(win, { siteOrigin, getKey }) {
  const original = win.fetch.bind(win);
  win.fetch = async (input, init = {}) => {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? String(input);
    const headers = init.headers ?? (typeof input === "object" && input && "headers" in input ? input.headers : undefined);
    let body = init.body;
    if (typeof Blob !== "undefined" && body instanceof Blob) body = await body.text();
    else if (body === undefined && isRequest && input.body) body = await input.clone().text();
    const reason = leakReason(url, { headers, body }, { siteOrigin, key: getKey() });
    if (reason) throw blocked(url, siteOrigin, reason);
    return original(input, init);
  };
  const beacon = win.navigator?.sendBeacon?.bind(win.navigator);
  if (beacon) {
    win.navigator.sendBeacon = (url, data) => (leakReason(url, { body: data }, { siteOrigin, key: getKey() }) || (typeof Blob !== "undefined" && data instanceof Blob && isOurs(url, siteOrigin) && getKey()) ? false : beacon(url, data));
  }
  const XHR = win.XMLHttpRequest?.prototype;
  if (XHR) {
    const open = XHR.open, setHeader = XHR.setRequestHeader, send = XHR.send;
    const state = new WeakMap();
    XHR.open = function (method, url, ...rest) {
      state.set(this, { url: String(url), headers: [] });
      return open.call(this, method, url, ...rest);
    };
    XHR.setRequestHeader = function (name, value) {
      const st = state.get(this);
      if (st) {
        st.headers.push([name, value]);
        const reason = leakReason(st.url, { headers: st.headers }, { siteOrigin, key: getKey() });
        if (reason) throw blocked(st.url, siteOrigin, reason);
      }
      return setHeader.call(this, name, value);
    };
    XHR.send = function (body) {
      const st = state.get(this);
      if (st) {
        const reason = leakReason(st.url, { headers: st.headers, body }, { siteOrigin, key: getKey() });
        if (reason) throw blocked(st.url, siteOrigin, reason);
      }
      return send.call(this, body);
    };
  }
}

/**
 * Point the running engine at `setup` ({router, model, key}) or, with null, back at the site's
 * default router, exactly as boot() would after a reload (runtime/index.js, engine.js).
 */
export function applySetup(engine, setup, { selectTopRouter, LlmClient }) {
  engine.byokKey = setup?.key || "";
  engine.routerOverride = setup?.router || "";
  engine.modelOverride = setup?.model || "";
  const selected = selectTopRouter(engine.top.manifest, engine.routerOverride, engine.byokKey, engine.modelOverride);
  if (selected.upgradedToByok) engine.routerOverride = selected.baseUrl;
  const publisherFunded = selected.publisherFunded === true;
  engine.userRouter = { baseUrl: selected.baseUrl, mock: selected.mock, publisherFunded };
  // A publisher-funded router never gets the visitor's key.
  engine.top.llm = new LlmClient({ baseUrl: selected.baseUrl, apiKey: publisherFunded ? "" : engine.byokKey, trace: engine.trace, mock: selected.mock, publisherFunded });
  engine.mockLLM = selected.mock;
  engine.publisherFundedLLM = publisherFunded;
  // Partner networks compiled earlier hold the previous router; compile them again on next use.
  engine.registry?.cache?.clear?.();
  return selected;
}

/** Keep the setup for this tab only (the runtime's tab slots), or clear it with null. */
export function storeSetup(storage, setup) {
  for (const item of TAB_ITEMS) { try { storage.removeItem(item); } catch { /* storage blocked */ } }
  if (!setup) return;
  try {
    storage.setItem("nsweb-byok-tab-key", setup.key);
    storage.setItem("nsweb-byok-model", setup.model || "");
    storage.setItem("nsweb-byok-router", setup.router); // written last: marks the setup complete
  } catch {
    for (const item of TAB_ITEMS) { try { storage.removeItem(item); } catch { /* storage blocked */ } }
  }
}

/** Remove every stored copy of a BYOK setup: tab slots, the stock panel's profiles and its cookie. */
export function forgetEverything({ session, local, doc }) {
  storeSetup(session, null);
  try {
    for (const k of Object.keys(local)) if (k.startsWith("nsweb-byok")) local.removeItem(k);
    local.removeItem(STORED_PROFILES);
  } catch { /* storage blocked */ }
  if (doc) doc.cookie = `${PROFILE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

const hostOf = (url) => { try { return new URL(url).host; } catch { return ""; } };

/** Activity line for a model call: /llm/default for the site's model, else the router's host. Never the key. */
export function routerLabel(endpoint, siteOrigin) {
  let u;
  try { u = new URL(endpoint, siteOrigin); } catch { return "unknown router"; }
  if (u.origin === new URL(siteOrigin).origin && u.pathname.startsWith("/llm/default")) return "/llm/default (the site's default model)";
  return `${u.host} (your own router)`;
}

/** Show each model call's router in the activity panel. */
export function mountActivity(doc, trace, siteOrigin) {
  const list = doc.querySelector("#activity-list");
  if (!list || !trace) return;
  trace.addEventListener("event", (e) => {
    const ev = e.detail;
    if (ev?.kind !== "model_call" || ev.phase !== "start") return;
    const li = doc.createElement("li");
    li.textContent = `Model call via ${routerLabel(ev.endpoint || "", siteOrigin)}`;
    list.append(li);
  });
}

/**
 * The router a BYOK-only site's manifest names (llm_router.byok_router) and the runtime's
 * suggested model for it, or null when the router is missing or on a SpendWrit origin.
 */
export function siteRouterSetup(manifest, providers, siteOrigin) {
  const router = normalizeRouter(manifest?.llm_router?.byok_router);
  if (routerProblem(router, siteOrigin)) return null;
  const preset = (providers || []).find((p) => normalizeRouter(p.router) === router);
  return { router, model: preset?.model || "", host: hostOf(router) };
}

/**
 * Wire the settings panel in index.html. The panel opens at once; saving and deleting wait for
 * `ready` ({engine, runtime}), the booted runtime, so a click during boot is not lost.
 * `siteRouter` (the Supplier storefronts and the Verifier): the site has no default model, so
 * the router field starts with the router the site's manifest names, and saving with that
 * field empty uses it. The key still goes only to the router in the field, from this browser.
 */
export function mountSettings(doc, { ready, siteOrigin, session = sessionStorage, local = localStorage, win = window, siteRouter = false }) {
  const $ = (id) => doc.querySelector(`[data-testid="${id}"]`);
  const open = $("settings-open");
  const panel = doc.querySelector("#byok-panel");
  const routerEl = $("byok-router-url");
  const modelEl = $("byok-model");
  const keyEl = $("byok-key");
  const status = doc.querySelector("#byok-status");
  if (!open || !panel || !routerEl || !modelEl || !keyEl || !status) return;
  const say = (text, warn = false) => { status.textContent = text; status.dataset.warn = String(warn); };
  const booted = Promise.resolve(ready).catch(() => null);
  // The stock runtime panel stays hidden and unused; empty its fields so it keeps no copy of a
  // key and sends no model-list request of its own with an old setup.
  const emptyStockPanel = () => {
    for (const id of ["ns-key", "ns-router", "ns-model"]) { const el = doc.querySelector(`#${id}`); if (el) el.value = ""; }
  };
  // A BYOK-only site: fill an empty router field (and model) with the manifest's router.
  const suggestSiteRouter = (b) => {
    const s = siteRouter && b ? siteRouterSetup(b.engine.top?.manifest, b.runtime.providers, siteOrigin) : null;
    if (!s || routerEl.value.trim()) return s;
    routerEl.value = s.router;
    if (!modelEl.value.trim()) modelEl.value = s.model;
    return s;
  };
  const noKeyText = (s) => (s
    ? `This site has no default model: add your own key to chat. The router field starts with ${s.host}, the router this site names; your key goes only to the router you save, straight from this browser.`
    : "This site has no default model: add your own key and router to chat. Your key goes only to that router, straight from this browser.");

  open.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    open.setAttribute("aria-expanded", String(!panel.hidden));
  });

  void booted.then((b) => {
    if (!b) { say("The assistant could not load, so no model settings apply.", true); return; }
    const { engine, runtime } = b;
    emptyStockPanel();
    const presets = doc.querySelector("#byok-presets");
    for (const name of PRESET_NAMES) {
      const p = runtime.providers.find((x) => x.name === name);
      if (!p || !presets) continue;
      const button = doc.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.dataset.testid = `byok-preset-${name.toLowerCase()}`;
      button.addEventListener("click", () => {
        routerEl.value = p.router;
        modelEl.value = p.model;
        say(`${name}: router and a suggested model filled in. Paste your ${name} key (create one at ${hostOf(p.keyUrl)}).`);
      });
      presets.append(button);
    }
    const host = engine.byokKey && !engine.publisherFundedLLM ? hostOf(engine.top?.llm?.baseUrl) : "";
    if (host) {
      if (!routerEl.value) routerEl.value = engine.routerOverride;
      if (!modelEl.value) modelEl.value = engine.modelOverride;
      say(`Using your own key with ${host}. It is sent only there, straight from this browser.`);
    } else if (siteRouter) {
      const s = suggestSiteRouter(b);
      if (!status.textContent) say(noKeyText(s));
    } else if (!status.textContent) {
      say("Using the site's default model (site-funded, rate-limited). Add your own key to use your own router.");
    }
  });

  $("byok-save")?.addEventListener("click", async () => {
    if (siteRouter && !routerEl.value.trim()) suggestSiteRouter(await booted);
    const router = normalizeRouter(routerEl.value);
    const key = keyEl.value.trim();
    const problem = routerProblem(router, siteOrigin) || (!modelEl.value.trim() ? "Enter a model your router supports." : "") || (!key ? "Paste your API key." : "");
    if (problem) { say(problem, true); return; }
    keyEl.value = "";
    // Stored at once (this tab only), so a reload during boot keeps it; applied once the runtime is up.
    const setup = { router, model: modelEl.value.trim().replace(/^(["'])(.*)\1$/, "$2").trim(), key };
    forgetEverything({ session, local, doc });
    storeSetup(session, setup);
    const b = await booted;
    if (!b) { say("The assistant could not load, so your key is not in use.", true); return; }
    const { engine, runtime } = b;
    setup.model = runtime.normalizeModelName(setup.model);
    applySetup(engine, setup, runtime);
    emptyStockPanel();
    routerEl.value = router;
    const host = hostOf(router);
    say(`Saved for this tab. Your key goes only to ${host}, straight from this browser. Checking that ${host} accepts browser calls…`);
    try {
      const headers = { Authorization: `Bearer ${key}` };
      if (host === "api.anthropic.com") headers["anthropic-dangerous-direct-browser-access"] = "true";
      const res = await win.fetch(`${router}/models`, { headers, credentials: "omit", signal: AbortSignal.timeout(8000) });
      say(res.ok
        ? `Saved for this tab. ${host} answered this browser; your key goes only there.`
        : `Saved for this tab. ${host} answered with HTTP ${res.status}: check the key and model. Your key goes only to ${host}.`, !res.ok);
    } catch {
      say(`Saved for this tab, but this browser could not reach ${host}. It may block browser calls (CORS). SpendWrit never relays keys, so pick a router that allows browser calls, such as OpenRouter or Otari.`, true);
    }
  });

  $("byok-delete")?.addEventListener("click", async () => {
    forgetEverything({ session, local, doc });
    routerEl.value = "";
    modelEl.value = "";
    keyEl.value = "";
    const b = await booted;
    if (b) applySetup(b.engine, null, b.runtime);
    emptyStockPanel();
    if (siteRouter) {
      suggestSiteRouter(b);
      say("Deleted. No key is stored in this browser any more. This site has no default model, so add a key to chat again.");
      return;
    }
    say("Deleted. No key is stored in this browser any more; the site's default model is in use.");
  });
}
