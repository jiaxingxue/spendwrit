// The row of agents under the chat: names from the running network, states from the runtime's trace,
// and no supplier before the visitor allows it. The model is scripted; the suppliers' networks are the
// published ones. Synthetic data only.
import { expect, test, type Page, type Route } from "@playwright/test";
import { SUPPLIER, chat, completion, gate, isModel, isolate, tid } from "./support";

const OWN = ["Front desk", "Requisition agent", "Quote collector", "Policy explainer", "Receipt explainer"];
type Body = { stream?: boolean; messages: { role: string }[]; tools?: { function: { name: string } }[] };

/** Front desk asks the quote collector, which asks Supplier A. Each answer waits until `step` lets it go. */
async function script(page: Page) {
  const seen = await isolate(page, []);
  const waiting: { agent: string; go: () => void }[] = [];
  await page.context().route((u) => isModel(u.href), async (route: Route) => {
    const body = route.request().postDataJSON() as Body;
    const offered = (body.tools ?? []).map((t) => t.function.name);
    const has = (name: string) => offered.find((n) => n.startsWith(name));
    const first = body.messages.at(-1)?.role !== "tool";
    const [agent, next] = has("quote_collector") ? ["Front desk", "quote_collector"] : has("spendwrit_supplier_a") ? ["Quote collector", has("spendwrit_supplier_a")!] : has("catalogue_agent") ? ["Storefront", "catalogue_agent"] : ["Catalogue agent", ""];
    await new Promise<void>((go) => waiting.push({ agent: `${agent} ${first ? "starts" : "ends"}`, go }));
    const call = { role: "assistant", content: null, tool_calls: [{ id: `call_${next}`, type: "function", function: { name: next, arguments: JSON.stringify({ request: "Does your ergonomic chair have lumbar support?" }) } }] };
    await route.fulfill(completion(body, first && next ? call : { role: "assistant", content: "Synthetic answer." })).catch(() => {});
  });
  /** Wait until the model is asked for this step, check the page meanwhile, then let it answer. */
  const step = async (agent: string, check: () => Promise<void>) => {
    await expect.poll(() => waiting[0]?.agent, { timeout: 30_000 }).toBe(agent);
    await check();
    waiting.shift()!.go();
  };
  return { seen, step };
}
const state = (page: Page, name: string) => tid(page, "agent").filter({ hasText: name });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe("agents row", () => {
  gate();

  test("@phone it names the desk's agents, lights the one that works, and shows a supplier's only after consent", async ({ page }) => {
    const { seen, step } = await script(page);
    const toSupplier = () => seen.filter((s) => Object.values(SUPPLIER).some((o) => s.url.startsWith(o))).length;
    await page.goto("/");
    await expect(tid(page, "agents-own").getByRole("listitem")).toHaveCount(OWN.length);
    expect(await tid(page, "agent").allInnerTexts()).toEqual(OWN.map((n) => expect.stringMatching(new RegExp(`^${n}\\s+Ready$`))));
    await expect(page.locator(".ns-agents")).toBeHidden();

    await chat(page, "Ask Supplier A about lumbar support");
    await step("Front desk starts", async () => {
      await expect(state(page, "Front desk")).toHaveAttribute("data-state", "working");
      await expect(tid(page, "agents-now")).toHaveText("Working: Front desk.");
    });
    await step("Quote collector starts", async () => {
      await expect(state(page, "Front desk")).toHaveAttribute("data-state", "waiting");
      await expect(state(page, "Quote collector")).toContainText("Working");
    });
    const allow = page.locator(".ns-consent:not(.ns-action-window)").getByRole("button", { name: "Allow", exact: true });
    await expect(allow).toBeVisible();
    // The question waits for the visitor: no supplier is named here or contacted.
    await expect(tid(page, "agent")).toHaveCount(OWN.length);
    expect(toSupplier()).toBe(0);
    await allow.click();
    await step("Storefront starts", async () => {
      await expect(tid(page, "agents-supplier")).toHaveCount(1);
      await expect(page.getByRole("list", { name: "Supplier A's agents" }).getByRole("listitem")).toHaveText([/Storefront\s+Working/, /Catalogue agent\s+Ready/]);
      await expect(tid(page, "agents-now")).toHaveText("Working: Supplier A: Storefront.");
      expect(await fits(page)).toBe(true);
    });
    await step("Catalogue agent starts", async () => { await expect(state(page, "Storefront")).toHaveAttribute("data-state", "waiting"); });
    await step("Storefront ends", async () => { await expect(state(page, "Catalogue agent")).toHaveAttribute("data-state", "finished"); });
    await step("Quote collector ends", async () => { await expect(state(page, "Storefront")).toHaveAttribute("data-state", "finished"); });
    await step("Front desk ends", async () => { await expect(state(page, "Quote collector")).toContainText("Finished"); });
    await expect(state(page, "Front desk")).toHaveAttribute("data-state", "finished");
    await expect(state(page, "Policy explainer")).toHaveAttribute("data-state", "ready");
    await expect(tid(page, "agents-now")).toHaveText("The agents have finished.");

    await page.locator("#ns-newchat").click();
    await expect(tid(page, "agents-supplier")).toBeHidden();
    await expect(tid(page, "agents-own").locator('[data-state="ready"]')).toHaveCount(OWN.length);
  });

  test("a declined supplier never appears and is never contacted", async ({ page }) => {
    const { seen, step } = await script(page);
    await page.goto("/");
    await chat(page, "Ask Supplier A about lumbar support");
    await step("Front desk starts", async () => {});
    await step("Quote collector starts", async () => {});
    await page.locator(".ns-consent:not(.ns-action-window)").getByRole("button", { name: /decline|deny|not now|skip/i }).click();
    await step("Quote collector ends", async () => { await expect(tid(page, "agents-supplier")).toHaveCount(0); });
    await step("Front desk ends", async () => {});
    await expect(tid(page, "agents-now")).toHaveText("The agents have finished.");
    await expect(tid(page, "agents-supplier")).toHaveCount(0);
    expect(seen.filter((s) => Object.values(SUPPLIER).some((o) => s.url.startsWith(o)))).toEqual([]);
  });
});
