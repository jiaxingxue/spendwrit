// Activity panel (design §3 Observable row, spec MVP Profile 0.3 §5): one line per runtime
// trace event that matters to the visitor: the router of each model call (/llm/default or the
// visitor's router host), origins contacted, MCP and tool calls, consent decisions, limits,
// errors. Keys are never shown: the runtime's trace holds none (a BYOK key is logged as
// "local BYOK (not shown)"), and every line also goes through `redact`.
/* global document */

/** The line the panel shows for one trace event, or null for events it skips. */
export function activityLine(ev) {
  const err = ev.status === "error" && ev.phase === "end" ? ` failed: ${ev.error}` : "";
  switch (ev.kind) {
    case "model_call":
      if (ev.phase === "start") return `Model call on ${String(ev.routerHost).startsWith("/") ? `this site's ${ev.routerHost} (default model)` : ev.routerHost} · model ${ev.model || "default"} · key: ${ev.keySource}`;
      return err ? `Model call on ${ev.routerHost}${err}` : null;
    case "compile":
      return ev.phase === "end" ? (err ? `Network check${err}` : `Loaded network ${ev.network} from ${ev.origin}`) : null;
    case "remote_fetch":
      if (ev.phase === "start") return `Contacting ${ev.peerOrigin} (agent files only)`;
      return err ? `Peer load from ${ev.peerOrigin}${err}` : `Loaded ${ev.peerOrigin}'s network ${ev.network}; it runs in this browser`;
    case "remote_call":
      return ev.phase === "start" ? `Running ${ev.peerOrigin}'s ${ev.network} here · private context sent: ${Object.keys(ev.requestPayload?.sly_data || {}).join(", ") || "none"}` : (err ? `${ev.peerOrigin}'s network${err}` : null);
    case "mcp_call":
      return ev.phase === "start" ? `MCP ${ev.method} to ${ev.peerOrigin}` : (err ? `MCP ${ev.method} to ${ev.peerOrigin}${err}` : null);
    case "consent":
      return `Consent ${ev.decision} for ${ev.peerOrigin}`;
    case "composition_limit":
      return `Limit: ${ev.reason}`;
    case "lab_consent":
      return `Consent: ${ev.decision === "allow" ? "allowed once" : "declined"} for ${ev.peerOrigin}`;
    case "lab_error":
      return `Stopped (${ev.reason}): ${ev.message}`;
    default:
      return null;
  }
}

/**
 * Mount the panel on `el` and follow `trace` (the runtime's TraceBus).
 *
 * :param redact: Removes secrets from a line (the page passes one that strips the active key).
 */
export function mountActivityPanel(el, trace, redact = (s) => s, doc = document) {
  const list = el.querySelector("ol") || el.appendChild(doc.createElement("ol"));
  const add = (ev) => {
    const line = activityLine(ev);
    if (!line) return;
    const li = doc.createElement("li");
    li.textContent = redact(line);
    li.dataset.kind = ev.kind;
    list.append(li);
    while (list.children.length > 200) list.firstElementChild.remove();
  };
  for (const ev of trace.events) add(ev);
  trace.addEventListener("event", (e) => add(e.detail));
  return { add };
}
