// Buyer site-action dispatch (src/actions/dispatch.js) against the frozen contract
// packages/contracts/site-actions/buyer-actions.json (design §2.3, §3 Site actions and
// User-owned writes rows; spec MVP Profile 0.3 §3.1, §5).
import { describe, expect, it, vi } from "vitest";
import contract from "../../../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const load = (): Promise<Any> => import(new URL("./dispatch.js", import.meta.url).href);
const def = (name: string) => contract.definitions.find((d) => d.register.name === name)!;
const ID = "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60";
const create = def("create_requisition").example_arguments;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("site-action dispatch", () => {
  it("registers the four contract actions with their contract fields and destinations", async () => {
    const { registerContractActions } = await load();
    const seen: Any[] = [];
    registerContractActions({ register: (d: Any) => seen.push(d) }, contract);
    expect(seen.map((d) => d.name)).toEqual(contract.actions.agentTools);
    for (const d of seen) {
      const c = def(d.name);
      const { execute, destination, ...register } = d;
      expect(register).toEqual(c.register);
      expect(destination).toEqual({ method: c.destination.method, path: c.destination.path });
      expect(typeof execute).toBe("function");
    }
  });

  it("create_requisition: POST /api/requisitions, the arguments as JSON, Idempotency-Key = the confirmed request ID", async () => {
    const { requestFor } = await load();
    const r = requestFor(def("create_requisition"), create, ID);
    expect(r).toMatchObject({ method: "POST", path: "/api/requisitions" });
    expect(r.headers["idempotency-key"]).toBe(ID);
    expect(JSON.parse(r.body)).toEqual(create);
  });

  it("request_quotes: path parameter filled and encoded, body holds only supplier_ids", async () => {
    const { requestFor } = await load();
    const r = requestFor(def("request_quotes"), { requisition_id: "req/../x", supplier_ids: ["spendwrit-supplier-a"] }, ID);
    expect(r.path).toBe("/api/requisitions/req%2F..%2Fx/quote-requests");
    expect(JSON.parse(r.body)).toEqual({ supplier_ids: ["spendwrit-supplier-a"] });
  });

  it("reads are GET with no body and no idempotency key", async () => {
    const { requestFor } = await load();
    const r = requestFor(def("get_request_status"), { request_id: ID }, undefined);
    expect(r).toMatchObject({ method: "GET", path: `/api/requests/${ID}/status`, body: undefined });
    expect(r.headers["idempotency-key"]).toBeUndefined();
  });

  it("a write without a UUID v4 request ID is refused before anything is sent", async () => {
    const { send } = await load();
    const fetchImpl = vi.fn();
    await expect(send(def("create_requisition"), create, { requestId: "inv:0" }, fetchImpl)).rejects.toThrow(/UUID v4/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends same-origin, never an Authorization header, never follows redirects", async () => {
    const { send } = await load();
    const fetchImpl = vi.fn(async () => json(200, { request_id: ID, receipt_id: "rcpt_1", state: "received" }));
    await send(def("create_requisition"), create, { requestId: ID }, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, Any];
    expect(url.startsWith("/")).toBe(true);
    expect(init).toMatchObject({ credentials: "same-origin", redirect: "error" });
    expect(Object.keys(init.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  it("a receipt bound to another request ID is an error (outcome unknown)", async () => {
    const { send } = await load();
    const fetchImpl = vi.fn(async () => json(200, { request_id: "00000000-0000-4000-8000-000000000000" }));
    await expect(send(def("create_requisition"), create, { requestId: ID }, fetchImpl)).rejects.toThrow(/another request ID/);
  });

  it("5xx after a write starts throws (the runtime reports unknown); 4xx is a refusal", async () => {
    const { send } = await load();
    await expect(send(def("create_requisition"), create, { requestId: ID }, async () => json(503, {}))).rejects.toThrow(/Outcome unknown/);
    const refused = await send(def("create_requisition"), create, { requestId: ID }, async () => json(422, { title: "Invalid", detail: "need_by is in the past", reason_code: "X" }));
    expect(refused).toEqual({ ok: false, status: 422, reason_code: "X", reason: "need_by is in the past" });
  });
});
