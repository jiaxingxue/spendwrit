// The Buyer Desk's activity list (design §3 Observable row): when, which agent, what it did, on which
// model, and what came of it, from the runtime's own trace. The trace has no record of the visitor's
// answers, so this page adds them: each contact allowed or declined, each write confirmed or declined.
//
// It is a reading aid kept in this tab only; the signed receipts are the audit record. No key, message,
// question, argument or answer text is shown, and every line also goes through `redact`.
/* global document, URL */
import { clock, el } from "./dom.js";
import { explain } from "./reasons.js";
import { routerLabel } from "./settings.js";

const KEEP = 200;
const TOOLS = {
  create_requisition: "Create the request",
  request_quotes: "Ask suppliers for quotes",
  get_request_status: "Look up a request's status",
  get_decision: "Read the policy decision",
  check_purchase_authority: "Check whether a purchase would be allowed",
  verify_receipt: "Check a receipt",
  get_mandate: "Read a payment permission",
  get_catalogue: "Read the catalogue",
  get_supplier_facts: "Read the supplier's facts",
};

/** A name from the runtime in words. Prefixes that only the software needs go: "spendwrit_supplier_a" is "Supplier A". */
export function words(name) {
  const supplier = /(?:^|_)supplier_([a-z])$/.exec(String(name))?.[1];
  if (supplier) return `Supplier ${supplier.toUpperCase()}`;
  const text = String(name ?? "").replace(/^(?:website|spendwrit)_/, "").replace(/_/g, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : "Unknown";
}
/** A tool's name in words. The runtime prefixes names (website_, a server's name), so match the end. */
export const toolLabel = (name) => TOOLS[Object.keys(TOOLS).find((t) => String(name).endsWith(t))] ?? words(name);
/** "Supplier A (its host)" for a known supplier's host, else the host. */
export function siteLabel(host) {
  const letter = /(?:^|[.-])supplier-([a-z])\./.exec(String(host))?.[1];
  return letter ? `Supplier ${letter.toUpperCase()} (${host})` : String(host ?? "another site");
}

/** The agent a span belongs to, with its site when it is not this page's own. */
function agentOf(trace, id, home) {
  for (let span = trace.spans.get(id); span; span = trace.spans.get(span.parent)) {
    if (span.kind === "agent") return span.origin && home && span.origin !== home ? `${siteLabel(span.origin).replace(/ \(.*/, "")}: ${words(span.agent)}` : words(span.agent);
  }
  return "This page";
}

/**
 * What came of a site action. The trace keeps only the start of a result, which is too short to hold its
 * state, so `outcomes` has the state of each whole receipt by request ID. Without it, "Done" is not claimed.
 */
function actionResult(tool, preview, outcomes) {
  const text = String(preview ?? "");
  const receipt = outcomes?.get(/"requestId"\s*:\s*"([\w-]+)"/.exec(text)?.[1]);
  const status = receipt?.status ?? /"status"\s*:\s*"(\w+)"/.exec(text)?.[1];
  if (status === "cancelled") return ["Not sent: you declined", "warn"];
  if (status === "unknown") return ["Outcome unknown. It is not sent again", "warn"];
  if (!receipt) return ["Answered"];
  if (receipt.ok === false) return [`Refused. ${explain(receipt.reason_code ? [receipt.reason_code] : []).why.join(" ")}`.trim(), "bad"];
  if (!/(?:create_requisition|request_quotes)$/.test(String(tool))) return ["Done"]; // a read: its own answer arrived
  if (receipt.state === "blocked") return ["Blocked by policy", "bad"];
  if (receipt.state === "outcome_unknown") return ["Outcome unknown. It is not sent again", "warn"];
  return ["Done"];
}

/**
 * One trace event as a change to one row: { key, who, what, model, result, tone }, or null for an event the
 * list skips. A span's end has the same key as its start, so it completes that row.
 */
export function activityRow(ev, trace, { home = "", siteOrigin = "https://site.invalid", outcomes } = {}) {
  const ending = ev.phase === "end";
  if (ev.phase === "update") return null;
  // An error's own text can repeat what someone wrote, so only its HTTP status is shown.
  const failed = ending && ev.status === "error" ? [["Failed", /\bHTTP \d{3}\b/.exec(String(ev.error))?.[0]].filter(Boolean).join(": "), "bad"] : null;
  const row = (who, what, done, extra = {}) => {
    const [result, tone = "plain"] = failed ?? (ending ? done : ["Running…"]);
    return { key: ev.id, who, what, result, tone, running: !ending, ...extra };
  };
  switch (ev.kind) {
    case "run": return row("You", "Sent a message", ["Answered"]);
    case "compile": return row("This page", "Loaded this site's agents", ["Done"]);
    case "model_call": {
      const model = `${ev.respModel || ev.model || "default"} via ${routerLabel(ev.endpoint || `https://${ev.routerHost}`, siteOrigin)}`;
      const chosen = ev.toolCalls?.length ? [`Next step: ${ev.toolCalls.map(toolLabel).join(", ")}`] : ["Wrote an answer"];
      return row(agentOf(trace, ev.parent, home), "Asked the model", ev.interrupted ? ["Stopped: you added guidance", "warn"] : chosen, { model });
    }
    case "tool": {
      const who = agentOf(trace, ev.parent, home);
      if (ev.toolKind === "agent") return row(who, `Handed over to ${words(ev.tool)}`, ["Finished"]);
      if (ev.toolKind === "website") return row(who, toolLabel(ev.tool), actionResult(ev.tool, ev.resultPreview, outcomes));
      // Contact with another site has its own rows; only a contact that never started is told here.
      if (/network/.test(ev.toolKind ?? "")) return ending && (failed || /^Skipped/.test(ev.resultPreview ?? "")) ? row(who, "Ask another site", ["Skipped", "warn"]) : null;
      return row(who, toolLabel(ev.tool), /^Error/.test(ev.resultPreview ?? "") ? ["Failed", "bad"] : ["Done"]);
    }
    case "remote_fetch": return row("This page", `Loaded agent files from ${siteLabel(ev.peerOrigin)}`, ["Done"]);
    case "remote_call": return row(agentOf(trace, ev.parent, home), `Asked ${siteLabel(ev.peerOrigin)} a question`, ["Answered"]);
    case "composition_limit": return { key: `limit-${ev.seq}`, who: "This page", what: "Stopped at a safety limit", result: String(ev.reason), tone: "warn" };
    // The fixed checks on supplier questions and answers (src/consent/supplier-guard.js).
    case "supplier_question_refused": return { key: `guard-${ev.seq}`, who: "This page", what: `Stopped a question to ${siteLabel(ev.peerOrigin)}`, result: "Not sent: it held something suppliers must not see", tone: "warn" };
    case "supplier_answer_replaced": return { key: `guard-${ev.seq}`, who: "This page", what: `Set aside an answer from ${siteLabel(ev.peerOrigin)}`, result: ev.reason === "catalogue not read" ? "Its catalogue was not read" : "It named something that is not in its catalogue", tone: "warn" };
    default: return null;
  }
}

/** Remove the active key, and anything shaped like one, from a line. */
export function redactor(getKey) {
  return (text) => {
    const key = getKey();
    const plain = key ? String(text).split(key).join("(hidden)") : String(text);
    return plain.replace(/\b(?:sk|pk|rk|key)-[\w-]{8,}/gi, "(hidden)").replace(/Bearer\s+\S+/gi, "Bearer (hidden)").slice(0, 240);
  };
}

/**
 * Mount the list. Returns { add(row), note(row), follow({ engine, trace, siteOrigin }) }; `follow` is called once the
 * runtime has started. Null when the page has no list.
 */
export function mountActivityLog(doc = document) {
  const list = doc.querySelector("#activity-list");
  if (!list) return null;
  let redact = redactor(() => "");
  const rows = new Map(); // key → { row, item }
  let own = 0;

  function add(change, at = Date.now()) {
    const key = change.key ?? `own-${own++}`;
    const old = rows.get(key);
    const row = { at, ...old?.row, ...change };
    const item = old?.item ?? el("li");
    item.dataset.tone = row.tone ?? "plain";
    item.replaceChildren(...[
      el("time", { datetime: new Date(row.at).toISOString() }, clock(row.at)),
      el("span", { class: "activity-what" }, el("strong", {}, redact(row.who)), ` ${redact(row.what)}`),
      row.model ? el("span", { class: "activity-model" }, redact(row.model)) : null,
      row.result ? el("span", { class: "activity-result" }, redact(row.result)) : null,
    ].filter(Boolean));
    rows.set(key, { row, item });
    if (!old) list.append(item);
    while (rows.size > KEEP) { const [first, { item: gone }] = rows.entries().next().value; gone.remove(); rows.delete(first); }
  }

  /** Add a row that carries its own time, unless its key is already listed: what the visitor did here says more. */
  function note({ at, ...row }) {
    if (!rows.has(row.key)) add(row, at);
  }

  /**
   * The visitor answered the write dialog for `action`. Its row began before the dialog opened, so it moves
   * below the answer, with the answer's time: nothing was sent before that.
   */
  function answered(action) {
    const [key, found] = [...rows].find(([, { row }]) => row.running && !row.answered && row.what === toolLabel(action)) ?? [];
    if (!found) return;
    rows.delete(key);
    rows.set(key, found);
    list.append(found.item);
    add({ key, at: Date.now(), answered: true });
  }

  function follow({ engine, trace, siteOrigin }) {
    redact = redactor(() => engine.byokKey || "");
    const outcomes = new Map(); // request ID → what its receipt says came of it
    const place = { home: new URL(siteOrigin).host, siteOrigin, outcomes };
    const execute = engine.actions?.execute;
    if (execute) engine.actions.execute = async function (...args) {
      const receipts = await execute.apply(this, args);
      for (const r of receipts ?? []) if (r.requestId) outcomes.set(r.requestId, { status: r.status, ok: r.result?.ok, state: r.result?.state, reason_code: r.result?.reason_code });
      while (outcomes.size > KEEP) outcomes.delete(outcomes.keys().next().value);
      return receipts;
    };
    const show = (ev) => { const row = activityRow(ev, trace, place); if (row) add(row, rows.get(row.key)?.row.at ?? ev.wall); };
    for (const ev of trace.events) show(ev);
    trace.addEventListener("event", (e) => show(e.detail));

    // The visitor's own answers. Each hook asks exactly as before; its answer passes through unchanged.
    const confirm = engine.onActionConfirm;
    if (confirm) engine.onActionConfirm = async (items, ...rest) => {
      const yes = await confirm(items, ...rest);
      for (const i of items) add({ who: "You", what: yes ? "Confirmed in the write dialog" : "Declined in the write dialog", result: `${toolLabel(i.action)}${yes ? "" : ": nothing was sent"}`, tone: yes ? "good" : "warn" });
      for (const i of items) answered(i.action);
      return yes;
    };
    const consent = engine.onConsent;
    if (consent) engine.onConsent = async (info) => {
      const decision = await consent(info);
      const no = decision === "decline";
      add({ who: "You", what: no ? "Declined a contact" : decision === "always" ? "Always allowed a contact" : "Allowed a contact", result: `${siteLabel(info.peerOrigin)}${no ? ": nothing was sent" : ""}`, tone: no ? "warn" : "good" });
      return decision;
    };
  }
  return { add, note, follow };
}
