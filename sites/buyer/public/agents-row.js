// The row of agents under the chat: who is on the desk, who works now and who has finished. The names
// come from the network this page runs, and from a supplier's own network once that supplier is
// contacted; what each one does comes from the runtime's trace, the same events the activity list uses.
// This module never fetches anything: a supplier's agents are known only from the session the runtime
// loaded after the visitor's consent. It replaces the runtime's own agent cards, which desk.css hides.
/* global document, URL, setTimeout, clearTimeout */
import { siteLabel, words } from "./activity-log.js";
import { el } from "./dom.js";

const STATES = { ready: "Ready", working: "Working", waiting: "Waiting", finished: "Finished", stopped: "Stopped" };
const SAY_AFTER = 400; // ms: agents hand over quickly, and a screen reader needs only where it settles

/** The agents of a network, front agent first, then those it can hand over to; its tools are not agents. */
export function agentsOf(network) {
  const names = [network.findFrontMan()];
  for (const name of names) {
    for (const ref of network.getAgentSpec(name)?.tools ?? []) {
      if (!names.includes(ref) && network.classifyTool(ref).kind === "agent") names.push(ref);
    }
  }
  return names;
}

/**
 * What each agent is doing in the current turn, from trace events. An agent that handed over is "waiting"
 * while the other one works, so only an agent that is itself busy reads "working".
 */
export function agentStates(trace) {
  const running = new Map(); // span ID → { key, parent: the agent span it works for, busy: agents working for it }
  const last = new Map(); // agent key → "finished" or "stopped"
  const clear = () => { running.clear(); last.clear(); };
  return {
    clear,
    /** Take one event in; true when a state may have changed. */
    take(ev) {
      if (ev.kind === "run" && ev.phase === "start") { clear(); return true; }
      if (ev.kind !== "agent") return false;
      if (ev.phase === "start") {
        let parent = ev.parent;
        while (parent && !running.has(parent)) parent = trace.spans.get(parent)?.parent;
        if (parent) running.get(parent).busy++;
        running.set(ev.id, { key: agentKey(ev.origin, ev.network, ev.agent), parent, busy: 0 });
        return true;
      }
      const span = running.get(ev.id);
      if (ev.phase !== "end" || !span) return false;
      running.delete(ev.id);
      if (running.has(span.parent)) running.get(span.parent).busy--;
      last.set(span.key, ev.status === "error" ? "stopped" : "finished");
      return true;
    },
    of(key) {
      const mine = [...running.values()].filter((s) => s.key === key);
      if (mine.length) return mine.some((s) => !s.busy) ? "working" : "waiting";
      return last.get(key) ?? "ready";
    },
  };
}

/** One agent of one network on one host. */
export const agentKey = (host, network, agent) => `${host} ${network} ${agent}`;

/**
 * Mount the row. Returns { follow({ engine, trace, siteOrigin }), addSession(session) }: `follow` once the
 * runtime has started, `addSession` for each supplier network it loads. Null when the page has no row.
 */
export function mountAgentsRow(doc = document) {
  const box = doc.querySelector('[data-testid="agents-row"]');
  if (!box) return null;
  const own = box.querySelector('[data-testid="agents-own"]');
  const suppliers = box.querySelector('[data-testid="agents-suppliers"]');
  const now = box.querySelector('[data-testid="agents-now"]');
  const shown = new Map(); // agent key → { item, state, name }
  const groups = new Map(); // host and network → the supplier's part of the row
  let states = null;
  let timer = null;

  function say(text) {
    clearTimeout(timer);
    timer = setTimeout(() => { if (now.textContent !== text) now.textContent = text; }, SAY_AFTER);
  }
  function paint() {
    for (const [key, { item, state }] of shown) {
      const is = states.of(key);
      if (item.dataset.state === is) continue;
      item.dataset.state = is;
      state.textContent = STATES[is];
    }
  }
  function add(list, host, network, site = "") {
    for (const agent of agentsOf(network)) {
      const state = el("span", { class: "agent-state" }, STATES.ready);
      const item = el("li", { "data-testid": "agent", "data-state": "ready" }, el("span", { class: "agent-name" }, words(agent)), " ", state);
      shown.set(agentKey(host, network.name, agent), { item, state, name: site ? `${site}: ${words(agent)}` : words(agent) });
      list.append(item);
    }
  }

  function addSession({ base, network }) {
    const { host } = new URL(base);
    const id = `${host} ${network.name}`;
    if (groups.has(id)) return;
    const site = siteLabel(host).replace(/ \(.*/, "");
    const list = el("ul", { role: "list", "aria-label": `${site}'s agents` });
    const group = el("div", { class: "agents-site", "data-testid": "agents-supplier" }, el("p", {}, site), list);
    group.hidden = true; // until its call starts
    add(list, host, network, site);
    groups.set(id, group);
    // Suppliers load side by side, so their order is by name, not by which came first.
    suppliers.replaceChildren(...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([, g]) => g));
  }

  function follow({ engine, trace, siteOrigin }) {
    states = agentStates(trace);
    add(own, new URL(siteOrigin).host, engine.top.network);
    box.hidden = false;
    trace.addEventListener("event", ({ detail: ev }) => {
      if (ev.kind === "remote_call" && ev.phase === "start") {
        const group = groups.get(`${ev.peerOrigin} ${ev.network}`);
        if (group) group.hidden = false;
      }
      if (states.take(ev)) paint();
      if (ev.kind === "run" && ev.phase === "end") say(ev.status === "error" ? "The agents stopped." : "The agents have finished.");
      else if (ev.kind === "agent") {
        const busy = [...shown.values()].filter(({ item }) => item.dataset.state === "working").map(({ name }) => name);
        if (busy.length) say(`Working: ${busy.join(", ")}.`);
      }
    });
    // A new chat starts from an empty desk: no supplier was contacted in it yet.
    doc.querySelector("#ns-newchat")?.addEventListener("click", () => {
      states.clear();
      paint();
      for (const group of groups.values()) group.hidden = true;
      say("");
    });
  }
  return { follow, addSession };
}
