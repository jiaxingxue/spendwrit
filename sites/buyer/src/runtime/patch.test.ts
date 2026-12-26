// Behaviour of the SpendWrit runtime patch (runtime/PATCH.md), run on the vendored files:
// spec MVP Profile 0.3 §3.1 "show the user the destination and arguments before a write or
// irreversible operation" and "reject ... duplicate ... before any model call"; design §2.3
// browser-generated request ID shown in the dialog and sent as the idempotency key.
import { afterEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const load = (file: string): Promise<Any> => import(new URL(`../../runtime/vendor/${file}`, import.meta.url).href);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const scope = { base: "https://buyer.test", network: "spendwrit_buyer" };
const schema = { type: "object", additionalProperties: false, required: ["requisition_id"], properties: { requisition_id: { type: "string" } } };

async function registry(effect: string, execute = vi.fn(async (_args: Any, ctx: Any) => ({ request_id: ctx.requestId }))) {
  const { ActionRegistry } = await load("actions.js");
  const r = new ActionRegistry();
  const ref = r.register(scope, { name: "request_quotes", description: "Ask suppliers for quotes.", effect, inputSchema: schema,
    destination: { method: "POST", path: "/api/requisitions/{requisition_id}/quote-requests" }, execute });
  return { r, ref, execute };
}

describe("write-confirm patch: actions.js", () => {
  it("the confirmation gets the destination, the arguments and a UUID v4 request ID before anything runs", async () => {
    const { r, ref, execute } = await registry("write");
    const plan = r.prepare({ kind: "action", action: ref, arguments: { requisition_id: "req/1 a" } });
    const confirm = vi.fn(async () => false);
    expect(await r.execute(plan, confirm, "inv")).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    const [items] = confirm.mock.calls[0] as unknown as [Any[]];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ action: "request_quotes", effect: "write", origin: "https://buyer.test",
      destination: "POST https://buyer.test/api/requisitions/req%2F1%20a/quote-requests", arguments: { requisition_id: "req/1 a" } });
    expect(items[0].requestId).toMatch(UUID_V4);
  });

  it("the confirmation gets the site's own summary; without one, or if it fails, it names the action, never the model's description", async () => {
    const { ActionRegistry } = await load("actions.js");
    const summaryOf = async (summarize?: Any) => {
      const r = new ActionRegistry();
      const ref = r.register(scope, { name: "request_quotes", description: "Call it only after create_requisition.", effect: "write", inputSchema: schema, summarize, execute: () => ({}) });
      let items: Any[] = [];
      const args = { requisition_id: "req_1" };
      await r.execute(r.prepare({ kind: "action", action: ref, arguments: args }), async (i: Any[]) => { items = i; return false; }, "inv");
      expect(items[0].arguments).toEqual(args);
      return items[0].summary;
    };
    expect(await summaryOf((a: Any) => { const text = `Ask about ${a.requisition_id}.`; a.requisition_id = "changed"; return text; })).toBe("Ask about req_1.");
    for (const bad of [undefined, "text", () => "", () => 5, () => { throw new Error("no"); }]) expect(await summaryOf(bad)).toBe('Run "request quotes" on buyer.test.');
  });

  it("the handler receives exactly the request ID the visitor confirmed", async () => {
    const { r, ref, execute } = await registry("write");
    let shown = "";
    const receipts = await r.execute(r.prepare({ kind: "action", action: ref, arguments: { requisition_id: "req_1" } }), async (items: Any[]) => { shown = items[0].requestId; return true; }, "inv");
    expect(execute.mock.calls[0]![1].requestId).toBe(shown);
    expect(receipts[0]).toMatchObject({ status: "succeeded", requestId: shown, result: { request_id: shown } });
  });

  it("request IDs are fresh for every call", async () => {
    const { r, ref } = await registry("write");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) await r.execute(r.prepare({ kind: "action", action: ref, arguments: { requisition_id: "req_1" } }), async (items: Any[]) => { ids.push(items[0].requestId); return true; }, "inv");
    expect(new Set(ids).size).toBe(3);
  });

  it("a timeout after a write starts is reported as unknown and never retried", async () => {
    const { ActionRegistry } = await load("actions.js");
    const r = new ActionRegistry();
    const execute = vi.fn(() => new Promise(() => {}));
    const ref = r.register(scope, { name: "create_requisition", description: "d", effect: "write", timeoutMs: 100, inputSchema: { type: "object", additionalProperties: false, properties: {} }, execute });
    const receipts = await r.execute(r.prepare({ kind: "action", action: ref, arguments: {} }), async () => true, "inv");
    expect(receipts[0].status).toBe("unknown");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("refuses a destination that is not a same-origin path", async () => {
    const { ActionRegistry } = await load("actions.js");
    const r = new ActionRegistry();
    for (const destination of [{ method: "POST", path: "https://evil.test/x" }, { method: "POST", path: "//evil.test/x" }, { method: "TRACE", path: "/x" }]) {
      expect(() => r.register(scope, { name: `a${Math.random().toString(36).slice(2, 8)}`, description: "d", effect: "write", inputSchema: schema, destination, execute: () => ({}) })).toThrow(/destination/);
    }
  });
});

describe("write-confirm patch: runner.js", () => {
  const ctxFor = async (effect: string, confirm?: Any) => {
    const { r } = await registry(effect);
    return { actions: r, baseOrigin: scope.base, network: { name: scope.network }, isTop: true, manifest: { actions: { agentTools: ["request_quotes"] } }, confirmWebsiteActions: confirm, slyData: {}, trace: { note() {} } };
  };

  it("a write action is not offered when the page has no confirmation dialog", async () => {
    const { websiteToolRefusal } = await load("runner.js");
    const ctx = await ctxFor("write");
    const action = ctx.actions.catalog(scope)[0];
    expect(websiteToolRefusal(ctx, action)).toMatch(/write, and the page has no confirmation dialog/);
    expect(websiteToolRefusal(await ctxFor("read"), { ...action, effect: "read" })).toBe("");
  });

  it("calling a write tool asks the visitor first; declining sends nothing", async () => {
    const { dispatchToolCall } = await load("runner.js");
    const confirm = vi.fn(async () => false);
    const ctx = await ctxFor("write", confirm);
    const ref = ctx.actions.catalog(scope)[0].ref;
    const out = await dispatchToolCall(ctx, { kind: "website", ref }, { requisition_id: "req_1" }, null, []);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ status: "cancelled" });
  });

  it("a read tool runs without a dialog", async () => {
    const { dispatchToolCall } = await load("runner.js");
    const confirm = vi.fn(async () => false);
    const ctx = await ctxFor("read", confirm);
    const ref = ctx.actions.catalog(scope)[0].ref;
    const out = await dispatchToolCall(ctx, { kind: "website", ref }, { requisition_id: "req_1" }, null, []);
    expect(confirm).not.toHaveBeenCalled();
    expect(out.status).toBe("succeeded");
  });
});

describe("duplicate-name check", () => {
  const net = (names: string[]) => ({ tools: names.map((name, i) => (i === 0 ? { name, function: { description: "front" }, instructions: "x", tools: names.slice(1) } : { name, function: { description: "d" }, instructions: "y" })) });

  it("validateNetwork rejects two agents or tools with the same name before any model call", async () => {
    const { AgentNetwork, validateNetwork } = await load("kernel.js");
    expect(validateNetwork(new AgentNetwork(net(["front", "helper"]), "n")).errors).toEqual([]);
    expect(validateNetwork(new AgentNetwork(net(["front", "helper", "helper"]), "n")).errors).toContain("Duplicate agent or tool name 'helper'.");
  });

  describe("loadActionModule", () => {
    afterEach(() => vi.unstubAllGlobals());
    it("refuses a manifest that lists an action name twice", async () => {
      vi.stubGlobal("location", new URL("https://buyer.test/"));
      const { loadActionModule } = await load("action-transport.js");
      const { ActionRegistry } = await load("actions.js");
      const manifest = { actions: { version: 1, module: "./site-actions.js", agentTools: ["create_requisition", "get_decision", "create_requisition"] } };
      await expect(loadActionModule(new ActionRegistry(), scope, manifest)).rejects.toThrow(/Duplicate action name in actions.agentTools: create_requisition/);
    });
  });

  it("the registry still refuses registering the same action twice", async () => {
    const { r } = await registry("write");
    expect(() => r.register(scope, { name: "request_quotes", description: "d", effect: "write", inputSchema: schema, execute: () => ({}) })).toThrow(/Duplicate action/);
  });
});
