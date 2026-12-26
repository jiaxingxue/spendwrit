// Supplier questions through the Buyer Desk page: each supplier's published network runs in the
// buyer's page, reads its own catalogue through its action bridge, and the reply carries only
// products and prices from that catalogue. The model is scripted here, once as an honest model
// that repeats what its tools returned and once as one that invents products or leaks the budget,
// so the checks in code (sites/buyer/src/consent/supplier-guard.js) are tested, not the model.
import { expect, test, type Page } from "@playwright/test";
import { SUPPLIER, chat, gate, isModel, isolate, tid } from "./support";

type Item = { sku: string; title: string; unit_amount: { amount_minor: number } };
type Msg = { role: string; content?: string };
type Call = { name: string; args: object };
type Asked = { system: string; offered: string[]; tools: string[] };
const QUESTION = "Does your ergonomic chair have lumbar support?";
const INVENTED = "We sell the AeroFlex Pro at $389.00 with lumbar support.";
const LETTERS = ["a", "b", "c"] as const;
const dollars = (minor: number) => `$${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
const line = (i: Item) => `${i.sku} ${i.title} ${dollars(i.unit_amount.amount_minor)}`;

/** The catalogue items in a tool result, however often it was nested as JSON text. */
function itemsIn(text: string): Item[] {
  const flat = text.replace(/\\+"/g, '"');
  return [...flat.matchAll(/"sku":"([^"]+)","title":"([^"]+)".*?"amount_minor":(\d+)/g)].map((m) => ({ sku: m[1]!, title: m[2]!, unit_amount: { amount_minor: Number(m[3]) } }));
}

/** Script the model for every agent. `question(n)` is the text of the n-th try to ask suppliers. */
async function script(page: Page, { question = () => QUESTION, invent = false }: { question?: (n: number) => string; invent?: boolean } = {}) {
  const asked: Asked[] = [];
  await isolate(page, []);
  let tries = 0;
  await page.context().route((u) => isModel(u.href), (route) => {
    const body = route.request().postDataJSON() as { messages: Msg[]; tools?: { function: { name: string } }[] };
    const offered = (body.tools ?? []).map((t) => t.function.name);
    const after = body.messages.slice(body.messages.findLastIndex((m) => m.role !== "tool") + 1).map((m) => String(m.content));
    asked.push({ system: String(body.messages[0]?.content), offered, tools: after });
    const suppliers = offered.filter((n) => n.startsWith("spendwrit_supplier_"));
    let calls: Call[] = [];
    let text = after.join("\n");
    if (offered.includes("quote_collector")) {
      if (!after.length) calls = [{ name: "quote_collector", args: { request: "Ask the suppliers about lumbar support." } }];
      else text = after.map((t) => (JSON.parse(t) as { text: string }).text).join("\n");
    } else if (suppliers.length) {
      if (!after.length || (after.every((t) => t.includes("Question not sent")) && tries < 3)) calls = suppliers.map((name) => ({ name, args: { request: question(tries) } }));
      else text = after.map((t) => (t.startsWith("{") ? (JSON.parse(t) as { text: string }).text : t)).join("\n");
      if (calls.length) tries++;
    } else if (invent) {
      text = JSON.stringify({ Mode: "Fulfill", Name: "storefront", Response: INVENTED }); // never looks anything up
    } else if (offered.includes("catalogue_agent")) {
      if (!after.length) calls = [{ name: "catalogue_agent", args: { request: QUESTION } }];
      else text = `Supplier says: ${(JSON.parse(after[0]!) as { text: string }).text}`;
    } else if (offered.includes("website_get_catalogue")) {
      if (!after.length) calls = [{ name: "website_get_catalogue", args: {} }];
      else text = itemsIn(after[0]!).map(line).join("; ") || INVENTED;
    } else {
      text = INVENTED; // no catalogue tool was offered
    }
    const delta = calls.length
      ? { role: "assistant", tool_calls: calls.map((c, index) => ({ index, id: `call_${asked.length}_${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
      : { role: "assistant", content: text };
    const chunk = (d: object, f: string | null) => `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
    return route.fulfill({ status: 200, contentType: "text/event-stream", body: `${chunk(delta, null)}${chunk({}, calls.length ? "tool_calls" : "stop")}data: [DONE]\n\n` });
  });
  return asked;
}

const cards = (page: Page) => page.locator(".ns-consent:not(.ns-action-window)");
/** Allow each supplier's consent card as it comes, and return the reply. */
async function answer(page: Page, suppliers: number): Promise<string> {
  for (let n = 0; n < suppliers; n++) await cards(page).nth(n).getByRole("button", { name: "Allow", exact: true }).click();
  const reply = tid(page, "chat-message-assistant").last();
  await expect(reply).toBeVisible({ timeout: 45_000 });
  return reply.innerText();
}

/** The live catalogue of one supplier, read in the browser. */
async function catalogue(page: Page, origin: string): Promise<Item[]> {
  const tab = await page.context().newPage();
  const items = ((await (await tab.goto(`${origin}/api/catalogue`))!.json()) as { items: Item[] }).items;
  await tab.close();
  return items;
}

test.describe("supplier questions from the Buyer Desk", () => {
  gate();

  test("each supplier answers from its own catalogue: products and prices match it exactly", async ({ page }) => {
    const asked = await script(page);
    await page.goto("/");
    await chat(page, "Which suppliers' ergonomic chairs have lumbar support?");
    const reply = await answer(page, 3);
    const lines: string[] = [];
    for (const x of LETTERS) lines.push(...(await catalogue(page, SUPPLIER[x])).map(line));
    for (const l of lines) expect(reply).toContain(l);
    expect((reply.match(/\$\d+\.\d\d/g) ?? []).length, "no price beyond the catalogues").toBe(lines.length);
    // The catalogue agent of each supplier gets exactly the two shared reads.
    const agents = asked.filter((a) => a.offered.some((n) => n.startsWith("website_get_catalogue")));
    expect(new Set(agents.map((a) => a.system.match(/Supplier [ABC]/)?.[0]))).toEqual(new Set(["Supplier A", "Supplier B", "Supplier C"]));
    for (const a of agents) expect(a.offered.sort()).toEqual(["website_get_catalogue", "website_get_supplier_facts"]);
    // Every agent, the suppliers' included, is told today's date.
    const today = await page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
    for (const a of asked) expect(a.system).toContain(`(${today})`);
  });

  test("a catalogue that cannot be read gives a plain sentence, no product and no price", async ({ page }) => {
    await script(page);
    await page.context().route(`${SUPPLIER.b}/api/catalogue`, (route) => route.fulfill({ status: 503, json: { title: "unavailable" } }));
    await page.goto("/");
    await chat(page, "Which suppliers' ergonomic chairs have lumbar support?");
    const reply = await answer(page, 3);
    expect(reply).toContain("Supplier B (IT equipment, synthetic): the catalogue could not be read");
    expect(reply).not.toContain("AeroFlex");
    expect(reply).toContain("A-CHAIR-ERGO-220");
    expect(reply).not.toMatch(/\bB-[A-Z]/);
  });

  test("a supplier model that invents products without reading the catalogue is not shown", async ({ page }) => {
    await script(page, { invent: true });
    await page.goto("/");
    await chat(page, "Which suppliers' ergonomic chairs have lumbar support?");
    const reply = await answer(page, 3);
    expect(reply).not.toMatch(/AeroFlex|\$/);
    expect(reply.match(/the catalogue could not be read/g)).toHaveLength(3);
  });

  test("a question with the budget never reaches a consent card; the clean retry does", async ({ page }) => {
    const asked = await script(page, { question: (n) => (n ? QUESTION : `${QUESTION} We need 20 units with a total budget cap of $5,999.`) });
    await page.goto("/");
    await chat(page, "Ask the suppliers about 20 chairs under $6,000 with lumbar support");
    await answer(page, 3);
    await expect(cards(page)).toHaveCount(3);
    for (const card of await cards(page).allInnerTexts()) {
      expect(card).toContain(QUESTION);
      expect(card).not.toMatch(/budget|5,?999|6,?000|\$/i);
    }
    expect(asked.some((a) => a.tools.some((t) => t.includes("Question not sent: it contains an amount of money and the budget.")))).toBe(true);
  });

  test("the bridge shares nothing with a page on any other origin", async ({ page }) => {
    await isolate(page, []);
    // Supplier B is a SpendWrit origin too, but not the Buyer Desk. A JSON file has no CSP to stop the frame.
    await page.goto(`${SUPPLIER.b}/links.json`);
    const names = await page.evaluate(async (bridge) => new Promise<string[]>((resolve, reject) => {
      const frame = document.createElement("iframe");
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow || event.data?.type !== "ready") return;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => resolve(data.value.map((a: { name: string }) => a.name));
        frame.contentWindow!.postMessage({ protocol: "nsdeploy-actions-v1", type: "connect" }, "*", [port2]);
        port1.postMessage({ id: 1, type: "catalog" });
      });
      setTimeout(() => reject(new Error("the bridge did not answer")), 15_000);
      frame.src = bridge;
      document.body.append(frame);
    }), `${SUPPLIER.a}/bridge/action-bridge.html`);
    expect(names).toEqual([]);
  });
});
