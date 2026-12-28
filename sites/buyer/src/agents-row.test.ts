// The agents row (public/agents-row.js): names from the networks as published, states from the
// runtime's own trace bus. The row on the page: tests/e2e/agents-row.spec.ts. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { words } from "../public/activity-log.js";
// @ts-expect-error plain browser module without types
import { agentKey, agentsOf, agentStates } from "../public/agents-row.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const load = (file: string): Promise<Any> => import(new URL(`../runtime/vendor/${file}`, import.meta.url).href);
const { AgentNetwork } = await load("kernel.js");
const { TraceBus } = await load("trace.js");
const network = (file: string, change: (config: Any) => void = () => {}) => {
  const config = JSON.parse(readFileSync(resolve(import.meta.dirname, "../..", file), "utf8"));
  change(config);
  return new AgentNetwork(config, "test");
};

describe("names", () => {
  it("come from the network: its agents, front desk first, and never a tool or another site", () => {
    expect(agentsOf(network("buyer/public/spendwrit_buyer.network.json")).map(words)).toEqual(["Front desk", "Requisition agent", "Quote collector", "Policy explainer", "Receipt explainer"]);
    for (const x of ["a", "b", "c"]) expect(agentsOf(network(`supplier-${x}/public/spendwrit_supplier_${x}.network.json`)).map(words)).toEqual(["Storefront", "Catalogue agent"]);
  });

  it("follow the network when an agent is added or renamed", () => {
    const changed = network("buyer/public/spendwrit_buyer.network.json", (c) => {
      c.tools.push({ name: "returns_agent", instructions: "Synthetic." });
      c.tools.find((t: Any) => t.name === "quote_collector").tools.push("returns_agent", "front_desk");
    });
    expect(agentsOf(changed)).toEqual(["front_desk", "requisition_agent", "quote_collector", "policy_explainer", "receipt_explainer", "returns_agent"]);
  });
});

describe("states", () => {
  const setup = () => {
    const trace = new TraceBus();
    const states = agentStates(trace);
    trace.addEventListener("event", (e: Any) => states.take(e.detail));
    const agent = (name: string, parent: string | null, origin = "desk", net = "n") => trace.start("agent", { agent: name, parent, origin, network: net });
    const of = (name: string, origin = "desk", net = "n") => states.of(agentKey(origin, net, name));
    return { trace, states, agent, of };
  };

  it("light the agent that is busy; one that handed over waits, also across a supplier's call", () => {
    const { trace, agent, of } = setup();
    const run = trace.start("run");
    const desk = agent("front_desk", run);
    expect([of("front_desk"), of("quote_collector")]).toEqual(["working", "ready"]);
    const quotes = agent("quote_collector", trace.start("tool", { parent: desk }));
    expect([of("front_desk"), of("quote_collector")]).toEqual(["waiting", "working"]);
    const call = () => trace.start("remote_call", { parent: trace.start("tool", { parent: quotes }) });
    const a = agent("storefront", call(), "a", "sa");
    const b = agent("storefront", call(), "b", "sb");
    expect([of("quote_collector"), of("storefront", "a", "sa"), of("storefront", "b", "sb")]).toEqual(["waiting", "working", "working"]);
    trace.end(a);
    expect([of("quote_collector"), of("storefront", "a", "sa")]).toEqual(["waiting", "finished"]);
    trace.fail(b, new Error("synthetic"));
    expect([of("quote_collector"), of("storefront", "b", "sb")]).toEqual(["working", "stopped"]);
    trace.end(quotes);
    expect([of("front_desk"), of("quote_collector")]).toEqual(["working", "finished"]);
    trace.end(desk);
    trace.end(run);
    expect([of("front_desk"), of("policy_explainer")]).toEqual(["finished", "ready"]);
  });

  it("an agent asked twice at once is finished only when both are; a new turn starts clean", () => {
    const { trace, states, agent, of } = setup();
    const desk = agent("front_desk", trace.start("run"));
    const [one, two] = [agent("requisition_agent", desk), agent("requisition_agent", desk)];
    trace.end(one);
    expect([of("front_desk"), of("requisition_agent")]).toEqual(["waiting", "working"]);
    trace.end(two);
    expect([of("front_desk"), of("requisition_agent")]).toEqual(["working", "finished"]);
    trace.end(desk);
    trace.start("run");
    expect([of("front_desk"), of("requisition_agent")]).toEqual(["ready", "ready"]);
    agent("front_desk", null);
    states.clear();
    expect(of("front_desk")).toBe("ready");
  });
});
