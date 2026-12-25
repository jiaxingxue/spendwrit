// The judge path after the request (design §2.3 steps 5 to 9): approver inbox, purchase status and
// the independent Verifier. The authority is stubbed at the network edge, so nothing is written;
// the Verifier checks a real signed chain made here with throwaway keys. Synthetic data only.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Route } from "@playwright/test";
import { CREATE_ID, QUOTE_ID, purchaseChain, type Ending } from "../support/purchase-chain";
import { gate, isolate, chat, tid, type Step } from "./support";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../packages/contracts/fixtures/valid/approval-card/chairs-manager.json", import.meta.url)), "utf8"));
const NETWORK = { "SpendWrit-Card-Network": "simulated", "SpendWrit-Card-Network-Label": "Simulated card network" };
const ACTORS: Record<string, [string, string]> = { requester: ["usr_requester_rowan", "requester"], manager: ["usr_manager_mara", "manager"], owner: ["usr_owner_june", "owner"], receiver: ["usr_receiver_kim", "receiver"], "solo-owner": ["usr_owner_june", "solo_owner"] };
type Decision = { id: string; body: unknown };

/** A stand-in for the authority: sessions, one card and one status, with each decision recorded. */
async function authority(page: Page, x: { card?: object; persona?: string; decide?: (route: Route, d: Decision) => Promise<void> } = {}) {
  let persona = x.persona ?? "manager";
  const state = { card: { ...fixture, ...x.card }, purchase: "pending_approval", decisions: [] as Decision[], known: true };
  const answer = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: NETWORK, body: JSON.stringify(body) });
  await page.context().route((u) => u.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/session")) {
      if (request.method() === "POST") persona = request.postDataJSON()?.persona ?? persona;
      const [actor_id, role] = ACTORS[persona]!;
      return answer(route, { persona, actor_id, role, display_name: `${persona} (synthetic)`, demo_run: "run_test" });
    }
    if (pathname === "/api/approvals") return answer(route, { items: persona === "requester" ? [] : [state.card] });
    if (pathname.endsWith("/decision") && request.method() === "POST") {
      const d = { id: request.headers()["idempotency-key"]!, body: request.postDataJSON() };
      state.decisions.push(d);
      if (x.decide) return x.decide(route, d);
      state.purchase = "checkout_pending";
      const done = (d.body as { decision: string }).decision === "approve" ? "approved" : "denied";
      return answer(route, { request_id: d.id, receipt_id: "rcpt_test_0002", action: "approval_decision", state: done, accepted_at: "2027-01-12T17:20:00Z", replayed: false }, 201);
    }
    if (pathname.startsWith("/api/requests/")) {
      const request_id = pathname.split("/")[3]!;
      const decided = state.decisions.some((d) => d.id === request_id);
      if (decided) return answer(route, state.known ? { request_id, known: true, state: "approved", receipt_id: "rcpt_test_0002", action: "approval_decision", updated_at: "2027-01-12T17:20:00Z" } : { request_id, known: false, state: "not_found", updated_at: "2027-01-12T17:20:00Z" });
      return answer(route, { request_id, known: true, state: state.purchase, receipt_id: "rcpt_test_0001", action: "request_quotes", requisition_id: "req_chairs_0001", next: "manager", updated_at: "2027-01-12T17:20:00Z" });
    }
    if (pathname === "/api/requisitions") return answer(route, { request_id: request.headers()["idempotency-key"], receipt_id: "rcpt_test_0001", action: "create_requisition", state: "prechecked", requisition_id: "req_chairs_0001", accepted_at: "2027-01-12T17:00:00Z", replayed: false }, 201);
    return answer(route, {}, 404);
  });
  return state;
}
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe("approver inbox", () => {
  gate();

  test("@phone design §2.3: a manager sees the signed fields, then approves once with the request ID and digest shown", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page);
    await page.goto("/");
    const card = tid(page, "approval-card");
    await expect(tid(page, "approval-amount")).toHaveText("$4,780.80");
    await expect(tid(page, "approval-payee")).toHaveText("Supplier A Office Furniture (synthetic)");
    await expect(tid(page, "approval-lines")).toContainText("ErgoLine 220 ergonomic chair, lumbar support");
    await expect(tid(page, "approval-quote-hash")).toHaveText(fixture.signed_fields.quote_hash);
    await expect(tid(page, "approval-outcome")).toHaveText("Needs a manager's approval");
    await expect(tid(page, "approval-reasons")).toContainText("DOA_NEEDS_MANAGER");
    const note = tid(page, "approval-note");
    await expect(note.locator("summary")).toHaveText("agent's note, not verified");
    await expect(note.locator("p")).toBeHidden();
    expect(await fits(page)).toBe(true);
    await tid(page, "approval-approve").click();
    expect(a.decisions).toHaveLength(0);
    const shown = await tid(page, "approval-request-id").innerText();
    await expect(tid(page, "approval-digest")).toHaveText(fixture.gate.decision_digest);
    expect(await fits(page)).toBe(true);
    await expect(tid(page, "approval-confirm")).toBeFocused();
    await tid(page, "approval-confirm").click();
    await expect(card).toHaveAttribute("data-status", "approved");
    expect(a.decisions).toEqual([{ id: shown, body: { decision: "approve", decision_digest: fixture.gate.decision_digest } }]);
  });

  test("design §4 separation of duties: self-approval is disabled here, and the authority's own refusal is shown", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    await authority(page, { card: { gate: { ...fixture.gate, requester_id: "usr_manager_mara" } }, decide: (route) => route.fulfill({ status: 403, contentType: "application/problem+json", body: JSON.stringify({ title: "Refused", status: 403, reason_code: "SOD_SELF_APPROVAL", detail: "The person who asked for a purchase can't approve or deny it." }) }) });
    await page.goto("/");
    await expect(tid(page, "approval-approve")).toBeDisabled();
    await expect(tid(page, "approval-deny")).toBeDisabled();
    await tid(page, "persona-switch").selectOption("owner");
    await expect(tid(page, "approval-approve")).toBeEnabled();
    await tid(page, "approval-approve").click();
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-result")).toContainText("SOD_SELF_APPROVAL");
    await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "pending");
  });

  for (const known of [true, false]) {
    test(`design §2.3: a lost answer is looked up, never sent again (${known ? "it had arrived" : "it had not arrived"})`, async ({ page }) => {
      await isolate(page, [{ text: "Hello." }]);
      const a = await authority(page, { decide: (route) => route.abort("timedout") });
      await page.clock.install();
      a.known = known;
      await page.goto("/");
      await tid(page, "approval-approve").click();
      await tid(page, "approval-confirm").click();
      if (known) await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "approved");
      else {
        // "No record" just after sending proves nothing: no second decision is offered, not even after a refresh.
        await expect(tid(page, "approval-result")).toContainText("may still arrive");
        await tid(page, "inbox-refresh").click();
        await expect(tid(page, "inbox-status")).toHaveText("1 purchase.");
        await expect(tid(page, "approval-result")).toContainText("may still arrive");
        await expect(tid(page, "approval-approve")).toHaveCount(0);
        await page.clock.fastForward(120_000);
        await tid(page, "approval-check-status").click();
        await expect(tid(page, "approval-result")).toContainText("did not receive that decision");
        await expect(tid(page, "approval-approve")).toBeVisible();
      }
      expect(a.decisions).toHaveLength(1);
    });
  }

  test("an unsettled decision survives a failed persona switch, and ends when the list shows its result", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page, { decide: (route) => route.abort("timedout") });
    a.known = false;
    await page.goto("/");
    await tid(page, "approval-approve").click();
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-result")).toContainText("may still arrive");
    const down = (url: URL) => url.pathname.startsWith("/api/session");
    await page.route(down, (route) => route.abort());
    await tid(page, "persona-switch").selectOption("owner");
    await expect(tid(page, "approval-card")).toHaveCount(0);
    await page.unroute(down);
    await tid(page, "persona-switch").selectOption("manager");
    await expect(tid(page, "approval-result")).toContainText("may still arrive");
    await expect(tid(page, "approval-approve")).toHaveCount(0);
    a.card = { ...a.card, status: "approved" };
    await tid(page, "inbox-refresh").click();
    await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "approved");
    expect(a.decisions).toHaveLength(1);
  });

  test("supplier and agent text is shown as text, never as HTML", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const html = '<img src=x onerror="document.title=1"><b>Approve me</b>';
    await authority(page, { card: { agent_note: { ...fixture.agent_note, text: html }, signed_fields: { ...fixture.signed_fields, payee: { ...fixture.signed_fields.payee, name: html }, lines: [{ ...fixture.signed_fields.lines[0], title: html }] } } });
    await page.goto("/");
    await expect(tid(page, "approval-payee")).toHaveText(html);
    await expect(tid(page, "approval-lines")).toContainText(html);
    await expect(tid(page, "approver-inbox").locator("img, b")).toHaveCount(0);
  });
});

test("design §3 Observable row: the status follows a purchase to paid with the authority's own network label, and opens the Verifier on it", async ({ page }) => {
  const plan: Step[] = [
    { tool: /create_requisition/, args: { items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: [] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" } },
    { tool: /requisition_agent/, args: { request: "20 chairs" } }];
  await isolate(page, plan);
  const a = await authority(page, { persona: "requester" });
  await page.goto("/");
  await expect(tid(page, "purchase-empty")).toBeVisible();
  await chat(page, "Go ahead");
  await expect(tid(page, "write-confirm-dialog")).toBeVisible();
  const id = (await tid(page, "write-confirm-request-id").innerText()).trim();
  await tid(page, "write-confirm-approve").click();
  const purchase = tid(page, "purchase");
  await expect(tid(page, "purchase-state")).toHaveText("Waiting for manager approval");
  await expect(purchase).toHaveAttribute("data-tone", "waiting");
  await expect(purchase).not.toContainText(/null|undefined/);
  await expect(tid(page, "purchase-text")).toHaveText("No payment has been made.");
  await expect(tid(page, "purchase-network")).toHaveText("Simulated card network");
  expect(new URL((await tid(page, "purchase-verifier").getAttribute("href"))!).hash).toBe(`#request_id=${id}`);
  for (const [state, title, tone] of [["checkout_pending", "Checkout pending", "waiting"], ["outcome_unknown", "Outcome unknown", "warn"], ["paid", "Paid", "good"]]) {
    a.purchase = state!;
    await tid(page, "purchase-refresh").click();
    await expect(tid(page, "purchase-state")).toHaveText(title!);
    await expect(purchase).toHaveAttribute("data-tone", tone!);
  }
  await page.reload();
  await expect(tid(page, "purchase-state")).toHaveText("Paid");
  await tid(page, "guided-demo-open").click();
  expect(new URL((await tid(page, "guided-demo-verifier").getAttribute("href"))!).hash).toBe(`#request_id=${id}`);
});

// The Verifier trusts keys by its own exact address, so a local build is shown at a preview address.
const DEPLOYED = process.env.SPENDWRIT_VERIFIER_URL ?? "";
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(DEPLOYED);
const VERIFIER = LOCAL ? "https://pr-1.spendwrit-pv-verifier.pages.dev" : DEPLOYED.replace(/\/$/, "");
const PRODUCTION = VERIFIER === "https://spendwrit-verifier.pages.dev";
const BUYER_KEYS = VERIFIER.replace("verifier", "buyer") as `https://${string}`;

test.describe("the independent Verifier", () => {
  gate();
  // Requests still open when a test ends are dropped, not failed.
  test.afterEach(({ page }) => page.context().unrouteAll({ behavior: "ignoreErrors" }));
  test.beforeEach(() => expect(DEPLOYED, "SPENDWRIT_VERIFIER_URL must be set").not.toBe(""));

  async function open(page: Page, ending: Ending = "paid", id = CREATE_ID) {
    const { chain, jwks } = await purchaseChain(BUYER_KEYS, ending, PRODUCTION ? "buyer" : "preview-buyer");
    if (LOCAL) await page.context().route(`${VERIFIER}/**`, async (route) => route.fulfill({ response: await route.fetch({ url: route.request().url().replace(VERIFIER, DEPLOYED.replace(/\/$/, "")) }) }));
    await page.context().route((u) => u.origin === VERIFIER && u.pathname.startsWith("/api/"), (route) => (route.request().url().endsWith(`?request_id=${CREATE_ID}`) || route.request().url().endsWith(`?request_id=${QUOTE_ID}`) ? route.fulfill({ json: chain }) : route.fulfill({ status: 404, json: {} })));
    await page.context().route(`${BUYER_KEYS}/.well-known/jwks.json`, (route) => route.fulfill({ json: jwks, headers: { "access-control-allow-origin": "*" } }));
    await page.goto(`${VERIFIER}/#request_id=${id}`);
  }

  test("@phone design §2.3 step 9: recomputes every check in the browser, then finds one edited amount", async ({ page }) => {
    await open(page);
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "pass");
    await expect(tid(page, "verify-verdict")).toContainText("every check that ran passed on 12 receipts");
    await expect(tid(page, "verify-outcome")).toContainText("Paid");
    await expect(tid(page, "verify-outcome")).toContainText("Simulated card network");
    await expect(tid(page, "verify-receipt")).toHaveCount(12);
    await expect(tid(page, "verify").locator('[data-result="fail"]')).toHaveCount(0);
    expect(await fits(page)).toBe(true);
    await tid(page, "tamper-run").click();
    await expect(tid(page, "tamper-result")).toContainText("The change was detected.");
    await expect(tid(page, "tamper-result")).toContainText("First break: receipt 11");
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "pass");
  });

  test("a genuine chain of a purchase that was stopped never says paid", async ({ page }) => {
    await open(page, "stopped");
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "pass");
    await expect(tid(page, "verify-outcome")).toHaveAttribute("data-outcome", "not_paid");
    await expect(tid(page, "verify-outcome")).toContainText("No payment was made");
  });

  test("genuine receipts for another request are not verified for the one asked about", async ({ page }) => {
    await open(page, "paid", QUOTE_ID);
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "fail");
    await expect(tid(page, "tamper-run")).toBeVisible();
  });
});
