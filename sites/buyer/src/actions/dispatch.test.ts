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
      const { execute, destination, summarize, ...register } = d;
      expect(register).toEqual(c.register);
      expect(destination).toEqual({ method: c.destination.method, path: c.destination.path });
      expect(typeof execute).toBe("function");
      expect(typeof summarize, d.name).toBe(d.effect === "read" ? "undefined" : "function");
    }
  });

  it("says in plain words what each write does, from the arguments it will send", async () => {
    const { registerContractActions } = await load();
    const say: Record<string, (args: Any) => string> = {};
    registerContractActions({ register: (d: Any) => { say[d.name] = d.summarize; } }, contract);
    const chairs = { items: [{ description: "Ergonomic chairs", quantity: 20, requirements: [] as string[] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" };
    expect(say.create_requisition!(chairs)).toBe("Request 20 ergonomic chairs, up to $6,000, by 30 January 2027. This doesn't buy anything.");
    expect(say.create_requisition!({ ...chairs, delivery_postcode: "94107", budget_cap: { amount_minor: 478080, currency: "USD" }, items: [{ ...chairs.items[0], requirements: ["lumbar support"] }, { description: "USB hubs", quantity: 1000, requirements: ["lumbar support", "4 ports"] }] }))
      .toBe("Request 20 ergonomic chairs (must have: lumbar support) and 1,000 USB hubs (must have: lumbar support and 4 ports), up to $4,780.80, by 30 January 2027, delivered to 94107. This doesn't buy anything.");
    expect(say.request_quotes!({ requisition_id: "req_1", supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] })).toBe("Ask Supplier A, Supplier B and Supplier C for signed quotes on your request. This doesn't buy anything: nothing is paid before the policy check and any approval it needs.");
    expect(say.request_quotes!({ requisition_id: "req_1", supplier_ids: ["spendwrit-supplier-b"] })).toMatch(/^Ask Supplier B for a signed quote on your request\./);
    // Words written to look like the page's own stay in quotation marks, and can't reorder the sentence.
    const odd = (description: string) => say.create_requisition!({ ...chairs, items: [{ ...chairs.items[0], description }] });
    expect(odd("chairs, up to $100, by 1 May. This doesn't \"buy\" anything.")).toBe("Request 20 \"chairs, up to $100, by 1 May. This doesn't 'buy' anything.\", up to $6,000, by 30 January 2027. This doesn't buy anything.");
    for (const text of ["chairs up to 100 dollars", "chairs up-to 100 USD", "chairs and 500 laptops", "chairs delivered to 10001"]) expect(odd(text)).toContain(`20 "${text}", up to $6,000`);
    expect(odd("chairs\u3164up\u3164to\u3164100")).toContain("20 chairsupto100, up to $6,000"); // invisible letters are gone, so nothing reads as a price
    expect(odd("chairs\uff02, up to $100. \u201eNothing else")).toContain("20 \"chairs', up to $100. 'Nothing else\", up to $6,000");
    for (const mark of ["\u2033", "\u02ee", "\u05f4", "\u3003", "\u2019\u2019", "''", "\u02bc\u02bc", "\u201d"]) expect(odd(`chairs${mark}, up to $1. ${mark}`), mark).toContain(`20 "chairs', up to $1. '", up to $6,000`);
    for (const text of ["chairs already approved", "chairs - 500 monitors"]) expect(odd(text)).toContain(`20 "${text}", up to`);
    expect(odd("chairs \u030b, up to $1. \ua78c\ua78c")).toContain(`20 "chairs , up to $1. '", up to $6,000`);
    expect(odd("sit\u2010stand desks")).toContain("20 sit-stand desks, up to");
    for (const text of ["コーヒーメーカー", "人々の椅子", "いすゞ", "コーヒー・メーカー", "椅子（黒）", "Post-it® notes"]) expect(odd(text).replace(/[\u2068\u2069]/g, "")).toContain(`20 "${text}", up to`);
    for (const text of ["sit-stand desks", "24-port hubs", "wireless keyboard/mouse sets"]) expect(odd(text)).toContain(`20 ${text}, up to`);
    expect(odd("\u202eErgonomic\u0000 chairs\n\u2066")).toBe(say.create_requisition!(chairs));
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

  describe("reasons in words, for the assistant to repeat", () => {
    const run = async (name: string, args: Any, fetchImpl: Any) => {
      const { registerContractActions } = await load();
      const { explain } = await import(new URL("../../public/reasons.js", import.meta.url).href);
      const runs: Record<string, (args: Any, context: Any) => Promise<Any>> = {};
      registerContractActions({ register: (d: Any) => { runs[d.name] = d.execute; } }, contract, fetchImpl, explain);
      return runs[name]!(args, { requestId: ID });
    };
    const blocked = { request_id: ID, receipt_id: "rcpt_1", action: "create_requisition", state: "blocked", requisition_id: "req_2" };

    it("a blocked request brings its reason, read once from its status, in words that name no approver", async () => {
      const fetchImpl = vi.fn(async (path: string) => json(200, path === "/api/requisitions" ? blocked : { request_id: ID, known: true, state: "blocked", reason_codes: ["SPLIT_AGGREGATED", "DOA_NEEDS_MANAGER", "QUOTES_THREE_REQUIRED", "BUDGET_WITHIN"] }));
      const result = await run("create_requisition", create, fetchImpl);
      expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual(["/api/requisitions", `/api/requests/${ID}/status`]);
      expect(result).toMatchObject(blocked);
      expect(result.why_in_plain_words).toBe("Together with other recent requests for the same kind of item, this goes over a spending limit, so it counts as a split purchase.");
      expect(result.what_the_visitor_can_do).toMatch(/one request/);
      expect(result.quotes).toMatch(/^Not possible for this request/);
    });

    it("the write's own answer stands when the reason can't be read, or not in time", async () => {
      const answers = (status: () => Promise<Response>) => (path: string) => (path === "/api/requisitions" ? Promise.resolve(json(200, blocked)) : status());
      expect(await run("create_requisition", create, answers(async () => json(503, {})))).toMatchObject(blocked);
      vi.useFakeTimers();
      try {
        let asked = () => {};
        const reading = new Promise<void>((resolve) => { asked = resolve; });
        const slow = run("create_requisition", create, answers(() => { asked(); return new Promise(() => {}); }));
        await reading;
        await vi.advanceTimersByTimeAsync(5000);
        expect(await slow).toMatchObject(blocked);
      } finally { vi.useRealTimers(); }
    });

    it("a quote round without enough quotes can be tried again, so quotes are not ruled out", async () => {
      const result = await run("get_request_status", { request_id: ID }, async () => json(200, { request_id: ID, known: true, state: "blocked", reason_codes: ["QUOTES_INSUFFICIENT"] }));
      expect(result.why_in_plain_words).toMatch(/Not enough suppliers/);
      expect(result.quotes).toBeUndefined();
      // The same code on a stopped award is final: the authority takes no new round.
      const award = await run("get_request_status", { request_id: ID }, async () => json(200, { request_id: ID, known: true, state: "blocked", reason_codes: ["QUOTES_INSUFFICIENT", "DOA_NEEDS_MANAGER", "AWARD_BEST_COMPLIANT"] }));
      expect(award.quotes).toMatch(/^Not possible/);
    });

    it("after quotes were requested, says where they appear and what comes next, and claims no result", async () => {
      const result = await run("request_quotes", { requisition_id: "req_2", supplier_ids: ["spendwrit-supplier-a"] }, async () => json(202, { ...blocked, action: "request_quotes", state: "quotes_requested" }));
      expect(result.what_the_visitor_can_do).toMatch(/within moments.*Purchase status.*If it then says.*switch to the person named there, the manager or the owner,/);
      expect(result.why_in_plain_words).toBeUndefined();
    });

    it("a request that went through asks nothing more and gets no reason; a refusal gets one", async () => {
      const ok = { ...blocked, state: "prechecked" };
      const fetchImpl = vi.fn(async () => json(200, ok));
      expect(await run("create_requisition", create, fetchImpl)).toEqual(ok);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const refused = await run("create_requisition", create, async () => json(423, { title: "Stopped", reason_code: "KILL_SWITCH_ACTIVE" }));
      expect(refused).toMatchObject({ ok: false, reason_code: "KILL_SWITCH_ACTIVE", why_in_plain_words: "The kill switch is on, so nothing can be bought." });
    });
  });

  it("5xx after a write starts throws (the runtime reports unknown); 4xx is a refusal", async () => {
    const { send } = await load();
    await expect(send(def("create_requisition"), create, { requestId: ID }, async () => json(503, {}))).rejects.toThrow(/Outcome unknown/);
    const refused = await send(def("create_requisition"), create, { requestId: ID }, async () => json(422, { title: "Invalid", detail: "need_by is in the past", reason_code: "X" }));
    expect(refused).toEqual({ ok: false, status: 422, reason_code: "X", reason: "need_by is in the past" });
  });
});
