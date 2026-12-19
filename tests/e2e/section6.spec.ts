// The seven MVP Profile 0.3 §6 interoperability checks, live on the buyer (design §3.1).
import { expect, test } from "@playwright/test";
import { BUYER, BYOK_ROUTER, SUPPLIER, VISITOR_KEY, buyerOrigin, chat, gate, isByok, isModel, isolate, leaks, runLabCheck, saveByok, text, tid, type Sent } from "./support";

const REQUEST = "20 ergonomic chairs under $6,000 by 30 January";
const at = (s: Sent, origin: string) => new URL(s.url.replace(/^ws/, "http")).origin === origin;
const isSupplier = (s: Sent) => Object.values(SUPPLIER).some((o) => at(s, o));

test.describe("§6 MVP interoperability checks (design §3.1)", () => {
  gate();

  test("§6 check 1 (design §3.1 #1): Agent files footer opens the manifest and the front_desk + 4 network over HTTPS", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    await page.goto("/");
    const base = new URL(BUYER);
    expect(base.protocol === "https:" || ["127.0.0.1", "localhost"].includes(base.hostname)).toBe(true);
    const manifest = await (await page.request.get(new URL((await tid(page, "agent-files-manifest").getAttribute("href"))!, page.url()).href)).json();
    expect(manifest.networks.map((n: { name: string }) => n.name)).toContain("spendwrit_buyer");
    const network = await (await page.request.get(new URL((await tid(page, "agent-files-network").getAttribute("href"))!, page.url()).href)).json();
    const names = network.tools.map((t: { name: string }) => t.name);
    for (const a of ["front_desk", "requisition_agent", "quote_collector", "policy_explainer", "receipt_explainer"]) expect(names).toContain(a);
  });

  test("§6 check 2 (design §3.1 #2): chat runs on the site's default router, then on the visitor's BYOK router; activity panel names each", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Scripted answer." }]);
    await page.goto("/");
    await chat(page, "Hello");
    await expect(tid(page, "chat-message-assistant").last()).toContainText("Scripted answer.");
    expect(seen.some((r) => isModel(r.url) && !isByok(r.url))).toBe(true);
    await expect(tid(page, "activity-panel")).toContainText("/llm/default");
    await saveByok(page);
    await chat(page, "Hello again");
    await expect(tid(page, "chat-message-assistant")).toHaveCount(2);
    const byok = seen.filter((r) => isByok(r.url));
    expect(byok.length).toBeGreaterThan(0);
    expect((await byok[0]!.req!.allHeaders())["authorization"]).toBe(`Bearer ${VISITOR_KEY}`);
    await expect(tid(page, "activity-panel")).toContainText(new URL(BYOK_ROUTER).host);
  });

  test("§6 check 3 (design §3.1 #3): front_desk delegates to requisition_agent, whose site action stops at the write dialog; MCP capability answers", async ({ page }) => {
    const seen = await isolate(page, [
      { tool: /create_requisition/, args: { items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" } },
      { tool: /requisition_agent/, args: { request: REQUEST } },
    ]);
    await page.goto("/");
    await chat(page, REQUEST);
    await expect(tid(page, "write-confirm-dialog")).toBeVisible();
    const bodies = seen.filter((r) => isModel(r.url)).map(text);
    expect(bodies.some((b) => b.includes("requisition_agent"))).toBe(true);
    expect(bodies.some((b) => b.includes("create_requisition"))).toBe(true);
    expect(seen.filter((r) => r.method === "POST" && /\/api\/requisitions$/.test(r.url))).toHaveLength(0);
    await tid(page, "write-confirm-deny").click();
    await page.goto("/lab");
    const from = seen.length;
    expect(await runLabCheck(page, 3)).toBe("pass");
    // Independent evidence: the lab really called the buyer's MCP endpoint and got a 2xx answer.
    const mcp = seen.slice(from).filter((r) => r.method === "POST" && at(r, buyerOrigin()) && new URL(r.url).pathname === "/mcp");
    expect(mcp.length).toBeGreaterThan(0);
    expect((await mcp[0]!.req!.response())?.ok()).toBe(true);
  });

  test("§6 check 4 (design §3.1 #4): Supplier A's exact named network loads only after consent and runs in this browser", async ({ page }) => {
    const peerText = "Supplier A says: yes, lumbar support.";
    const seen = await isolate(page, [{ text: peerText }]);
    await page.goto("/lab");
    await tid(page, "lab-check-4").click();
    const card = tid(page, "consent-card").first();
    await expect(card).toBeVisible();
    await expect(card).toContainText(new URL(SUPPLIER.a).host);
    expect(seen.filter(isSupplier)).toHaveLength(0);
    const models = seen.filter((r) => isModel(r.url)).length;
    expect(await runLabCheck(page, 4)).toBe("pass");
    const peer = seen.filter((r) => at(r, SUPPLIER.a));
    expect(peer.some((r) => new URL(r.url).pathname.endsWith("/agent-manifest.json"))).toBe(true);
    expect(peer.some((r) => new URL(r.url).pathname.endsWith("/spendwrit_supplier_a.network.json"))).toBe(true);
    expect(peer.filter((r) => r.method !== "GET")).toHaveLength(0);
    // It ran here: the peer's agents called our (scripted) router and the lab renders the peer's answer.
    expect(seen.filter((r) => isModel(r.url)).length).toBeGreaterThan(models);
    await expect(tid(page, "lab-result-4")).toContainText(peerText);
  });

  test("§6 check 5 (design §3.1 #5): with a key active, peers never receive it and Supplier B's router is never contacted", async ({ page }) => {
    const bManifest = await (await page.request.get(`${SUPPLIER.b}/agent-manifest.json`)).json();
    const bRouter = new URL(bManifest.llm_router.base_url, `${SUPPLIER.b}/`).origin;
    expect(bRouter).not.toBe(new URL(BYOK_ROUTER).origin);
    const seen = await isolate(page, [{ text: "Peer answer." }]);
    await page.goto("/lab");
    await saveByok(page);
    const from = seen.length;
    expect(await runLabCheck(page, 5)).toBe("pass");
    const run = seen.slice(from);
    expect(run.some((r) => at(r, SUPPLIER.b))).toBe(true);
    expect(run.filter((r) => isModel(r.url)).length).toBeGreaterThan(0);
    expect(run.filter((r) => isModel(r.url)).every((r) => isByok(r.url))).toBe(true);
    expect(seen.filter((r) => at(r, bRouter)).map((r) => r.url)).toEqual([]);
    expect(await leaks(seen)).toEqual([]);
    await expect(tid(page, "activity-panel")).toContainText(new URL(BYOK_ROUTER).host);
    await expect(tid(page, "activity-panel")).not.toContainText(new URL(bRouter).host);
  });

  test("§6 check 6 (design §3.1 #6): private context is absent at the peer unless a named field is allowed", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Received private context: none" }]);
    await page.goto("/lab");
    const secrets = Object.values(JSON.parse(await tid(page, "lab-private-context-6").innerText()) as Record<string, unknown>)
      .map(String).filter((v) => v.length >= 4);
    expect(secrets.length).toBeGreaterThan(0);
    const from = seen.length;
    expect(await runLabCheck(page, 6)).toBe("pass");
    const run = seen.slice(from);
    expect(run.some(isSupplier)).toBe(true);
    // The peer's own traffic (its model calls and anything sent to supplier origins) carries none of the private values.
    for (const r of run.filter((x) => isModel(x.url) || isSupplier(x))) for (const v of secrets) expect(text(r), `${r.url} carries ${v}`).not.toContain(v);
    await expect(tid(page, "lab-result-6")).toContainText(/none/i);
    for (const v of secrets) await expect(tid(page, "lab-result-6")).not.toContainText(v);
  });

  test("§6 check 7 (design §3.1 #7): invalid network, cycle, over budget and denied origin stop with the specific visible error", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Should not be reached for an invalid network." }]);
    await page.goto("/lab");
    const reasons: Record<string, RegExp> = { "invalid-network": /invalid|not a valid/i, cycle: /cycle|loop/i, "over-budget": /budget|limit|max/i, "denied-origin": /denied|not allowed|blocked/i };
    for (const [kind, reason] of Object.entries(reasons)) {
      const before = seen.filter((r) => isModel(r.url)).length;
      await tid(page, `lab-error-${kind}`).click();
      const out = tid(page, `lab-error-output-${kind}`);
      await expect(out).toHaveAttribute("data-status", "error");
      await expect(out).toHaveAttribute("data-reason", kind);
      await expect(out).toContainText(reason);
      if (kind === "invalid-network") expect(seen.filter((r) => isModel(r.url)).length).toBe(before); // §3.1: before any model call
    }
  });
});

test.describe("design §1 judge path surfaces", () => {
  gate();
  test("design §1/v3: synthetic-data banner, labelled persona switch and six-step guided demo on a cold browser", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    await page.goto("/");
    await expect(tid(page, "synthetic-data-banner")).toContainText(/synthetic/i);
    await tid(page, "persona-switch").selectOption("manager");
    await expect(tid(page, "persona-current")).toContainText(/manager/i);
    await tid(page, "guided-demo-open").click();
    for (let i = 1; i <= 6; i++) await expect(tid(page, `guided-demo-step-${i}`)).toBeVisible();
    await expect(tid(page, "guided-demo-reset")).toBeVisible();
  });
});
