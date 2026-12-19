// The seven MVP Profile 0.3 §6 interoperability checks, live on the buyer (design §3.1).
import { expect, test } from "@playwright/test";
import { BUYER, BYOK_ROUTER, VISITOR_KEY, chat, gate, isolate, runLabCheck, saveByok, tid } from "./support";

const REQUEST = "20 ergonomic chairs under $6,000 by 30 January";
const isModel = (url: string) => url.startsWith(BYOK_ROUTER) || new URL(url).pathname.startsWith("/llm/default");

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
    expect(seen.some((r) => new URL(r.url()).pathname.startsWith("/llm/default"))).toBe(true);
    await expect(tid(page, "activity-panel")).toContainText("/llm/default");
    await saveByok(page);
    await chat(page, "Hello again");
    await expect(tid(page, "chat-message-assistant")).toHaveCount(2);
    const byok = seen.filter((r) => r.url().startsWith(BYOK_ROUTER));
    expect(byok.length).toBeGreaterThan(0);
    expect((await byok[0]!.allHeaders())["authorization"]).toBe(`Bearer ${VISITOR_KEY}`);
    await expect(tid(page, "activity-panel")).toContainText(new URL(BYOK_ROUTER).host);
  });

  test("§6 check 3 (design §3.1 #3): front_desk delegates to requisition_agent, whose site action stops at the write dialog; MCP capability passes", async ({ page }) => {
    const seen = await isolate(page, [
      { tool: /create_requisition/, args: { items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" } },
      { tool: /requisition_agent/, args: { request: REQUEST } },
    ]);
    await page.goto("/");
    await chat(page, REQUEST);
    await expect(tid(page, "write-confirm-dialog")).toBeVisible();
    const bodies = seen.filter((r) => isModel(r.url())).map((r) => r.postData() ?? "");
    expect(bodies.some((b) => b.includes("requisition_agent"))).toBe(true);
    expect(bodies.some((b) => b.includes("create_requisition"))).toBe(true);
    await tid(page, "write-confirm-deny").click();
    await page.goto("/lab");
    expect(await runLabCheck(page, 3)).toBe("pass");
  });

  test("§6 check 4 (design §3.1 #4): Supplier A's exact named network loads only after consent and runs in this browser", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Supplier A says: yes, lumbar support." }]);
    await page.goto("/lab");
    await tid(page, "lab-check-4").click();
    const card = tid(page, "consent-card").first();
    await expect(card).toBeVisible();
    await expect(card).toContainText(/spendwrit-supplier-a|supplier-a/i);
    const isPeer = (u: string) => !u.startsWith(new URL(BUYER).origin) && !isModel(u) && new URL(u).hostname.includes("supplier");
    expect(seen.filter((r) => isPeer(r.url()))).toHaveLength(0);
    expect(await runLabCheck(page, 4)).toBe("pass");
    expect(seen.some((r) => isPeer(r.url()) && r.url().endsWith("/agent-manifest.json"))).toBe(true);
    expect(seen.filter((r) => isPeer(r.url()) && r.method() === "POST")).toHaveLength(0);
  });

  test("§6 check 5 (design §3.1 #5): with a key active, peers never receive it and Supplier B's router is ignored", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Peer answer." }]);
    await page.goto("/lab");
    await saveByok(page);
    expect(await runLabCheck(page, 5)).toBe("pass");
    const models = seen.filter((r) => isModel(r.url()));
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((r) => r.url().startsWith(BYOK_ROUTER))).toBe(true);
    for (const r of seen.filter((x) => new URL(x.url()).hostname.includes("supplier"))) {
      expect(JSON.stringify([r.url(), await r.allHeaders(), r.postData()])).not.toContain(VISITOR_KEY);
    }
  });

  test("§6 check 6 (design §3.1 #6): private context is absent at the peer unless a named field is allowed", async ({ page }) => {
    await isolate(page, [{ text: "Received private context: none" }]);
    await page.goto("/lab");
    expect(await runLabCheck(page, 6)).toBe("pass");
    await expect(tid(page, "lab-result-6")).toContainText(/none/i);
  });

  test("§6 check 7 (design §3.1 #7): invalid network, cycle, over budget and denied origin stop with visible errors", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Should not be reached for an invalid network." }]);
    await page.goto("/lab");
    for (const kind of ["invalid-network", "cycle", "over-budget", "denied-origin"]) {
      const before = seen.filter((r) => isModel(r.url())).length;
      await tid(page, `lab-error-${kind}`).click();
      const out = tid(page, `lab-error-output-${kind}`);
      await expect(out).toHaveAttribute("data-status", "error");
      await expect(out).not.toBeEmpty();
      if (kind === "invalid-network") expect(seen.filter((r) => isModel(r.url())).length).toBe(before); // §3.1: before any model call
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
