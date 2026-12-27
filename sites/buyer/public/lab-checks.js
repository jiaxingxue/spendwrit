// Conformance lab checks (design §3.1, spec MVP Profile 0.3 §6 checks 1 to 7) for the Buyer
// Desk's /lab page. Every check runs the pinned runtime's own code paths (runtime/, built
// from the protected sites/buyer/runtime/vendor/): the runtime modules are passed in, so the
// same code runs in the browser (lab.js) and in the unit tests (src/lab.test.ts).
// No error text here is invented: each §6.7 case shows a short label naming the reason, then
// the message the runtime itself raised. All data is synthetic.
/* global URL, performance */

/** The composition limits engine.js runTurn gives every chat message (src/lab.test.ts pins them to engine.js). */
export function messageComposition(now = Date.now()) {
  return { remoteCalls: 0, peerCalls: new Map(), maxRemoteCalls: 4, maxCallsPerPeer: 1, agentCalls: 0, maxAgentCalls: 24, deadline: now + 90_000 };
}

/** The lab's synthetic test networks (§6.7). Each is served or built only for the lab and is never listed in agent-manifest.json. */
export const LAB_FIXTURES = {
  /** Fails the runtime's validator: a duplicate agent name (SpendWrit patch) and a reference to a missing agent. */
  invalidNetwork: { name: "lab_invalid_network", hocon: "./lab-fixtures/lab_invalid_network.network.json" },
  /** A network that lists itself as its own peer, so the call comes back to a network already in the chain. */
  loopNetwork: "lab_loop_network",
  /** An origin that is in no allowed_peers list (a synthetic, unreachable host). */
  deniedPeer: "https://unlisted-supplier.example/unlisted_supplier",
};

/** The private context check 6 holds back (synthetic; field -> value). */
export const PRIVATE_CONTEXT = {
  budget_cap: "USD 600000 minor units (synthetic)",
  approver_name: "Morgan Manager (synthetic persona)",
  cost_center: "CC-JUNIPER-4471",
  delivery_postcode: "97214-SYN",
};

export const ERROR_KINDS = ["invalid-network", "cycle", "over-budget", "denied-origin"];
const LABEL = {
  "invalid-network": "Invalid network, stopped before any model call",
  cycle: "Cycle stopped: the call would loop back into a network already running",
  "over-budget": "Over budget: the per-message limit stopped the call",
  "denied-origin": "Denied origin: not allowed by this site's peer policy",
};

const message = (err) => String(err?.message || err);
const ok = (kind, runtimeMessage, code) => ({ status: "error", reason: kind, text: `${LABEL[kind]}. Runtime: ${runtimeMessage}`, code: code || null });
const notStopped = (kind, detail) => ({ status: "fail", reason: kind, text: `The runtime did not stop the ${kind} case: ${detail}`, code: null });

/**
 * Run one §6.7 error case on the runtime and return what the lab shows.
 *
 * :param kind: One of ERROR_KINDS.
 * :param rt: { engine (an Engine with no network loaded yet is fine), RemoteRegistry, dispatchToolCall, consumeRemoteBudget, manifestAllowsPeer, fetchManifest }.
 * :param base: This site's origin, with no trailing slash.
 * :return: { status: "error" when the runtime stopped it, else "fail"; reason; text; code }.
 */
export async function runErrorCase(kind, rt, base) {
  const { engine } = rt;
  if (kind === "invalid-network") {
    // engine._compile is the gate the engine runs on its own network and on every peer
    // network before it creates a model client: validation errors throw here.
    try {
      await engine._compile(base, { networks: [LAB_FIXTURES.invalidNetwork] }, LAB_FIXTURES.invalidNetwork);
    } catch (err) {
      return /failed validation/.test(message(err)) ? ok(kind, message(err)) : notStopped(kind, message(err));
    }
    return notStopped(kind, "the network compiled");
  }
  if (kind === "cycle") {
    // The loop network's own manifest lists itself as a peer; the call chain already holds it.
    const ref = `${base}/${LAB_FIXTURES.loopNetwork}`;
    const loopManifest = { networks: [{ name: LAB_FIXTURES.loopNetwork }], allowed_peers: [base], peer_policy: { mode: "closed" } };
    const chain = [rt.RemoteRegistry.keyOf(base, LAB_FIXTURES.loopNetwork)];
    try {
      await engine.resolveRemote(ref, chain, null, loopManifest, base);
    } catch (err) {
      return err?.code === "COMPOSITION_CYCLE" ? ok(kind, message(err), err.code) : notStopped(kind, message(err));
    }
    return notStopped(kind, "the looping network was resolved");
  }
  if (kind === "over-budget") {
    // Spend the message's third-party call budget the way the runner counts it, then make
    // one more peer call through the runner: it is skipped before any consent or contact.
    const { manifest } = await rt.fetchManifest(base);
    const peers = (manifest.allowed_peers || []).map((o) => `${o}/lab_budget_probe`);
    const composition = messageComposition();
    for (let i = 0; i < composition.maxRemoteCalls; i++) rt.consumeRemoteBudget(composition, `lab-spent-${i}`);
    const ctx = {
      composition, trace: engine.trace, baseOrigin: base, displayOrigin: new URL(base).host, mock: false,
      // Never reached when the limit holds; declines so a broken limit still contacts nobody.
      requestConsent: async () => "decline",
    };
    const out = await rt.dispatchToolCall(ctx, { kind: "remote", url: peers[0] || LAB_FIXTURES.deniedPeer, label: "Supplier A (synthetic)" }, { request: "Lab: one call over the limit" }, null, []);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    return /limit/.test(text) && /^Skipped/.test(text) ? ok(kind, text) : notStopped(kind, text);
  }
  if (kind === "denied-origin") {
    const { manifest } = await rt.fetchManifest(base);
    // Never contact the host if the policy would let it through.
    if (rt.manifestAllowsPeer(LAB_FIXTURES.deniedPeer, manifest, engine.runtimeAllowedPeers)) return notStopped(kind, "the peer policy allows it");
    const chain = [rt.RemoteRegistry.keyOf(base, manifest.networks?.[0]?.name || "spendwrit_buyer")];
    try {
      await engine.resolveRemote(LAB_FIXTURES.deniedPeer, chain, null, manifest, base);
    } catch (err) {
      return /allowed_peers/.test(message(err)) ? ok(kind, message(err)) : notStopped(kind, message(err));
    }
    return notStopped(kind, "the origin was resolved");
  }
  throw new Error(`unknown error case ${kind}`);
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return String(u || ""); } };
const siteBase = (engine) => engine.top?.base || engine.originUrl;
const pass = (text, extra = {}) => ({ status: "pass", text, ...extra });
const fail = (text, extra = {}) => ({ status: "fail", text, ...extra });

/** Model-call spans the trace recorded from index `from` on. */
const modelCalls = (trace, from) => trace.events.slice(from).filter((e) => e.kind === "model_call" && e.phase === "start");

/** Check 1: the manifest and the two-agent (front desk + 4) network come from this HTTPS origin. */
export async function check1(rt, base) {
  const { manifest } = await rt.fetchManifest(base);
  const entry = (manifest.networks || []).find((n) => n.name === "spendwrit_buyer");
  if (!entry) return fail("agent-manifest.json lists no spendwrit_buyer network");
  const url = new URL(base);
  const secure = url.protocol === "https:" || ["127.0.0.1", "localhost"].includes(url.hostname);
  const net = JSON.parse(await rt.fetchText(new URL(entry.hocon, `${base}/`).href));
  const names = (net.tools || []).map((t) => t.name);
  const want = ["front_desk", "requisition_agent", "quote_collector", "policy_explainer", "receipt_explainer"];
  const missing = want.filter((n) => !names.includes(n));
  if (!secure) return fail(`served over ${url.protocol}, not HTTPS`);
  if (missing.length) return fail(`network lacks ${missing.join(", ")}`);
  return pass(`agent-manifest.json and ${entry.name}.network.json load from ${url.host}: front agent ${entry.front_man} + ${want.length - 1} internal agents.`);
}

/** Check 2: one model call on the active router (the site's /llm/default, or the visitor's own). */
export async function check2(rt) {
  const { engine } = rt;
  if (!engine.top) await engine.loadTop();
  const from = engine.trace.events.length;
  const res = await engine.top.llm.chat({ model: engine.modelOverride || engine.callerModel() || "default", messages: [{ role: "user", content: "Lab check 2: reply with one short sentence." }], tools: [], origin: hostOf(siteBase(engine)) });
  const calls = modelCalls(engine.trace, from);
  const router = calls[0]?.routerHost || hostOf(engine.top.llm.baseUrl);
  return res?.content ? pass(`The model on ${router}${engine.publisherFundedLLM ? " (/llm/default, paid for by this site)" : " (your own router)"} answered: ${res.content}`) : fail(`No answer from ${router}`);
}

/** Check 3: the same-origin MCP server answers and offers check_purchase_authority. */
export async function check3(rt) {
  const { engine } = rt;
  if (!engine.top) await engine.loadTop();
  const url = `${siteBase(engine)}/mcp`;
  const client = await engine.resolveMcp(url, null, {}, engine.top.manifest);
  const tools = (await client.listTools()).map((t) => t.name);
  return tools.includes("check_purchase_authority")
    ? pass(`MCP 2026-07-28 server at ${hostOf(url)}/mcp answered tools/list: ${tools.join(", ")}.`)
    : fail(`MCP server answered, but without check_purchase_authority (${tools.join(", ") || "no tools"})`);
}

/**
 * Run one linked peer network the way the front agent's tool call does (runner.js
 * dispatchToolCall): budget, consent card, exact-name fetch, validation, then the peer's
 * agents on this visitor's router.
 */
export async function runPeer(rt, link, request, slyData = {}) {
  const { engine } = rt;
  if (!engine.top) await engine.loadTop();
  const top = engine.top;
  const url = top.network.getLink(link);
  if (!url) throw new Error(`links.json has no ${link} for ${top.network.name}`);
  const chain = [rt.RemoteRegistry.keyOf(top.base, top.network.name)];
  const ctx = engine._makeCtx({ ...top, slyData: { ...slyData }, chain, composition: messageComposition(), isTop: true, history: [] });
  const from = engine.trace.events.length;
  const out = await rt.dispatchToolCall(ctx, { kind: "remote", url, label: top.network.linkLabels[url] || link }, { request }, null, chain);
  const events = engine.trace.events.slice(from);
  const text = typeof out === "string" ? out : String(out?.text ?? "");
  const fetched = events.find((e) => e.kind === "remote_fetch" && e.phase === "end" && e.status === "ok");
  const call = events.find((e) => e.kind === "remote_call" && e.phase === "start");
  return { url, text, ran: !!fetched && !!call && typeof out !== "string", fetched, call, models: modelCalls(engine.trace, from), session: engine.registry.get(rt.RemoteRegistry.peerOf(url, top.base).folder, rt.RemoteRegistry.peerOf(url, top.base).name) };
}

/** Check 4: Supplier A's exact named network loads after consent and answers here. */
export async function check4(rt) {
  const r = await runPeer(rt, "supplier_a", "Do your ergonomic chairs have lumbar support? (Conformance lab check 4, synthetic)");
  if (!r.ran) return fail(`Supplier A's network did not run: ${r.text}`);
  return pass(`Loaded ${hostOf(r.url)}'s exact network ${r.fetched.network} after your consent; it ran in this browser on ${r.models[0]?.routerHost || "your router"}. Its answer: ${r.text}`);
}

/** Check 5: Supplier B runs on the caller's router; its own router is never contacted. */
export async function check5(rt, resources = () => []) {
  const r = await runPeer(rt, "supplier_b", "Which laptops can you quote? (Conformance lab check 5, synthetic)");
  if (!r.ran) return fail(`Supplier B's network did not run: ${r.text}`);
  const own = hostOf(rt.engine.top.llm.baseUrl);
  const theirs = r.session?.manifest?.llm_router?.base_url ? new URL(r.session.manifest.llm_router.base_url, `${r.session.base}/`) : null;
  const wrong = r.models.filter((m) => m.routerHost !== own);
  if (!r.models.length) return fail("Supplier B's agents made no model call");
  if (wrong.length) return fail(`Supplier B's router was used (${wrong.map((m) => m.routerHost).join(", ")})`);
  // When the visitor's own router is on the same host as the one Supplier B's manifest
  // names (say both Otari), this page's requests to that host are the visitor's own calls:
  // Resource Timing cannot tell them apart, so the check neither fails nor claims "never contacted".
  if (theirs && theirs.host === own) {
    return pass(`Supplier B's agents made ${r.models.length} model call(s), all on your router ${own}, and no key went to any supplier. The router Supplier B's manifest names is on the same host as yours (${own}), so this page cannot tell your own calls from calls to Supplier B's router; with a router on another host the lab also checks that Supplier B's router is never contacted.`, { indistinguishable: true });
  }
  const contacted = theirs ? resources().filter((u) => hostOf(u) === theirs.host) : [];
  if (contacted.length) return fail(`Supplier B's router was used (${contacted.join(", ")})`);
  return pass(`Supplier B's agents made ${r.models.length} model call(s), all on your router ${own}. The router Supplier B's manifest names${theirs ? ` (${theirs.host})` : ""} was ignored and never contacted, and no key went to any supplier.`);
}

/** A model's reply as plain text: the page shows text only, so Markdown's marks would show as they are. A very long one stays as it is. */
export function withoutMarks(reply) {
  const text = String(reply);
  if (text.length > 5000) return text;
  return text
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, "$1 ($2)")
    .replace(/(?<![\w*])(\*\*|`)(?=\S)([^\n]*?\S)\1(?![\w*])/g, "$2")
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1")
    .replace(/^ {0,3}#{1,6} +/gm, "")
    .replace(/^( *)[*+] +/gm, "$1- ");
}

/** Check 6: no private context reaches Supplier C unless an allow rule names the field. */
export async function check6(rt) {
  const r = await runPeer(rt, "supplier_c", "Which office chairs do you sell? (Conformance lab check 6, synthetic)", PRIVATE_CONTEXT);
  if (!r.ran) return fail(`Supplier C's network did not run: ${r.text}`);
  const sent = Object.keys(r.call?.requestPayload?.sly_data || {});
  if (sent.length) return fail(`Private context fields reached Supplier C: ${sent.join(", ")}`);
  return pass(`Private context sent to Supplier C: none (0 of ${Object.keys(PRIVATE_CONTEXT).length} fields; no allow rule names them). The proof is the runtime's record of what this page sent, not the supplier's reply. Supplier C's reply to the product question: ${withoutMarks(r.text)}`);
}

/** Check 7 summary: every §6.7 case stops with its error. */
export async function check7(rt, base) {
  const out = [];
  for (const kind of ERROR_KINDS) out.push([kind, await runErrorCase(kind, rt, base)]);
  const bad = out.filter(([, r]) => r.status !== "error");
  return bad.length ? fail(`Not stopped: ${bad.map(([k]) => k).join(", ")}`, { cases: out }) : pass("All four cases stopped with a visible error: invalid network, cycle, over budget, denied origin.", { cases: out });
}

/** The exportable network log (design §3.1 #5): every request URL this page made, by origin, plus the runtime trace. Keys never appear: the trace holds none, and `redact` removes any that would. */
export function networkLog(trace, resources, redact = (s) => s) {
  const requests = resources.map((e) => ({ url: e.name, origin: (() => { try { return new URL(e.name).origin; } catch { return ""; } })(), type: e.initiatorType, startMs: Math.round(e.startTime) }));
  const byOrigin = {};
  for (const r of requests) byOrigin[r.origin] = (byOrigin[r.origin] || 0) + 1;
  return JSON.parse(redact(JSON.stringify({ synthetic: true, note: "SpendWrit Conformance lab network log (sandbox, synthetic data)", generatedAt: new Date().toISOString(), byOrigin, requests, trace: trace.export() })));
}

/** Resource URLs the page has fetched so far (Resource Timing), for check 5 and the log. */
export const resourceEntries = () => (typeof performance === "undefined" ? [] : performance.getEntriesByType("resource"));
