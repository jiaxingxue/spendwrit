// The judge path after the request (design §2.3 steps 5 to 9): approver inbox, purchase status and
// the independent Verifier. The authority is stubbed at the network edge, so nothing is written;
// the Verifier checks a real signed chain made here with throwaway keys. Synthetic data only.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Route } from "@playwright/test";
import { CREATE_ID, QUOTE_ID, purchaseChain, type Ending } from "../support/purchase-chain";
import { verifyAssertion, verifyRegistration, type Registration, type Site } from "../../services/authority/src/webauthn";
import { scriptedMessage } from "../../sites/buyer/functions/llm/lib/script";
import { BUYER, completion, gate, isModel, isolate, chat, tid, type Step } from "./support";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../packages/contracts/fixtures/valid/approval-card/chairs-manager.json", import.meta.url)), "utf8"));
const summary = JSON.parse(readFileSync(fileURLToPath(new URL("../../packages/contracts/fixtures/valid/purchase-summary/pending-approval.json", import.meta.url)), "utf8"));
const NETWORK = { "SpendWrit-Card-Network": "simulated", "SpendWrit-Card-Network-Label": "Simulated card network" };
const ACTORS: Record<string, [string, string]> = { requester: ["usr_requester_rowan", "requester"], manager: ["usr_manager_mara", "manager"], owner: ["usr_owner_june", "owner"], receiver: ["usr_receiver_kim", "receiver"] };
type Decision = { id: string; body: unknown };

/** A stand-in for the authority: sessions, one card and one status, with each decision recorded. */
async function authority(page: Page, x: { card?: object; persona?: string; decide?: (route: Route, d: Decision) => Promise<void> } = {}) {
  let persona = x.persona ?? "manager";
  const state = { card: { ...fixture, ...x.card }, purchase: "pending_approval", decisions: [] as Decision[], goods: [] as Decision[], loseGoods: false, known: true, reasons: [] as string[], summary: true, quoteRounds: [] as unknown[], created: [] as (string | undefined)[], refuse: "", next: "manager", run: "run_test", stuck: false, waiting: true, sanctions: null as object | null, quoted: true };
  const answer = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: NETWORK, body: JSON.stringify(body) });
  await page.context().route((u) => u.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/session")) {
      if (pathname.endsWith("/reset")) {
        if (state.stuck) return; // no answer, as on a phone that lost its connection
        state.run = "run_fresh";
      } else if (request.method() === "POST") persona = request.postDataJSON()?.persona ?? persona;
      const [actor_id, role] = ACTORS[persona]!;
      return answer(route, { persona, actor_id, role, display_name: `${persona} (synthetic)`, demo_run: state.run });
    }
    if (pathname === "/api/approvals") return answer(route, { items: persona === "requester" || !state.waiting ? [] : [state.card] });
    if (pathname.endsWith("/decision") && request.method() === "POST") {
      const d = { id: request.headers()["idempotency-key"]!, body: request.postDataJSON() };
      state.decisions.push(d);
      if (x.decide) return x.decide(route, d);
      state.purchase = "checkout_pending";
      const done = (d.body as { decision: string }).decision === "approve" ? "approved" : "denied";
      return answer(route, { request_id: d.id, receipt_id: "rcpt_test_0002", action: "approval_decision", state: done, accepted_at: "2027-01-12T17:20:00Z", replayed: false }, 201);
    }
    if (pathname === "/api/requisitions/req_chairs_0001/goods-received") {
      const g = { id: request.headers()["idempotency-key"]!, body: request.postDataJSON() };
      state.goods.push(g);
      state.purchase = "goods_received";
      if (state.loseGoods) return route.abort("timedout");
      return answer(route, { request_id: g.id, receipt_id: "rcpt_test_0004", action: "confirm_goods_received", state: "goods_received", requisition_id: "req_chairs_0001", accepted_at: "2027-01-26T16:00:00Z", replayed: false }, 201);
    }
    if (pathname.startsWith("/api/requests/")) {
      const request_id = pathname.split("/")[3]!;
      if (pathname.endsWith("/purchase")) return answer(route, state.summary ? { ...summary, request_id, ...(state.quoted ? {} : { quotes: [] }), ...(state.sanctions ? { sanctions_list: state.sanctions } : {}) } : {}, state.summary ? 200 : 503);
      const decided = state.decisions.some((d) => d.id === request_id);
      if (decided) return answer(route, state.known ? { request_id, known: true, state: "approved", receipt_id: "rcpt_test_0002", action: "approval_decision", updated_at: "2027-01-12T17:20:00Z" } : { request_id, known: false, state: "not_found", updated_at: "2027-01-12T17:20:00Z" });
      return answer(route, { request_id, known: true, state: state.purchase, receipt_id: "rcpt_test_0001", action: "request_quotes", requisition_id: "req_chairs_0001", next: state.next, ...(state.reasons.length ? { reason_codes: state.reasons } : {}), updated_at: "2027-01-12T17:20:00Z" });
    }
    if (pathname === "/api/requisitions") state.created.push(request.headers()["spendwrit-demo-test"]);
    if (pathname === "/api/requisitions" && state.refuse) return answer(route, { title: "This test can't run now; nothing was created", detail: state.refuse, reason_code: "RECEIPT_REQUEST_MISMATCH" }, 409);
    if (pathname === "/api/requisitions") return answer(route, { request_id: request.headers()["idempotency-key"], receipt_id: "rcpt_test_0001", action: "create_requisition", state: "prechecked", requisition_id: "req_chairs_0001", accepted_at: "2027-01-12T17:00:00Z", replayed: false }, 201);
    if (pathname === "/api/requisitions/req_chairs_0001/quote-requests") {
      state.quoteRounds.push(request.postDataJSON());
      state.purchase = "pending_approval";
      return answer(route, { request_id: request.headers()["idempotency-key"], receipt_id: "rcpt_test_0003", action: "request_quotes", state: "quotes_requested", requisition_id: "req_chairs_0001", accepted_at: "2027-01-12T17:01:00Z", replayed: false }, 202);
    }
    return answer(route, {}, 404);
  });
  return state;
}
/** After a step that leads to a part of the page: on a phone the guide has closed by itself, on a wide screen it stays beside the page. */
async function guideStepsAside(page: Page) {
  if (page.viewportSize()!.width < 1000) return expect(tid(page, "guided-demo")).toBeHidden();
  await expect(tid(page, "guided-demo")).toBeVisible();
  await tid(page, "guided-demo-close").click();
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
    // In words, with the date needed and every quote; codes, hash and key wait under Details.
    await expect(tid(page, "approval-reasons")).toContainText("a manager has to approve it");
    await expect(tid(page, "approval-reasons")).not.toContainText(/[A-Z]+_[A-Z]+/);
    await expect(tid(page, "approval-need-by")).toHaveText("30 January 2027");
    await expect(card.getByTestId("quote")).toHaveCount(3);
    await expect(card.getByTestId("quotes")).toContainText("$5,400.00");
    await expect(card.getByTestId("quotes")).toContainText("Not chosen: $619.20 more.");
    await expect(tid(page, "approval-scope")).toContainText("You approve only the supplier, items and amount");
    await expect(tid(page, "approval-quote-hash")).toBeHidden();
    await expect(tid(page, "approval-requester")).toHaveText("Rowan (requester)");
    await tid(page, "approval-details").locator("summary").click();
    await expect(tid(page, "approval-details")).toContainText("usr_requester_rowan");
    await expect(tid(page, "approval-quote-hash")).toBeVisible();
    await expect(tid(page, "approval-codes")).toContainText("DOA_NEEDS_MANAGER");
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

  test("@phone design §2.3 step 6: over $5,000 the owner sets up a passkey on this device, and its answer is good for this card", async ({ page }) => {
    // Chromium's virtual device stands in for the phone; the authority's own checks run on what it signs.
    const site = { origin: new URL(BUYER).origin } as Site;
    const device = await page.context().newCDPSession(page);
    await device.send("WebAuthn.enable");
    const { authenticatorId } = await device.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page, { persona: "owner", card: { gate: { ...fixture.gate, outcome: "NEEDS_OWNER", required_role: "owner", step_up_required: true, reason_codes: ["DOA_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED"] } } });
    const asked = { register: "cmVnaXN0ZXItY2hhbGxlbmdlLTAwMDAwMDAwMDE", approve: "YXBwcm92ZS1jaGFsbGVuZ2UtMDAwMDAwMDAwMDE" };
    const common = { rp_id: new URL(BUYER).hostname, timeout_ms: 300_000 };
    const known: Registration[] = [];
    await page.context().route((u) => u.pathname === "/api/passkeys/challenge", (route) => route.fulfill({ json: { ...common, challenge_id: "chl_register_0001", challenge: asked.register, rp_name: "SpendWrit demo", user: { id: "c3BlbmR3cml0", name: "SpendWrit demo owner (synthetic)" }, algorithms: [-7, -257], exclude_credential_ids: known.map((k) => k.credential_id) } }));
    await page.context().route((u) => u.pathname === "/api/passkeys", async (route) => {
      const body = route.request().postDataJSON() as Registration;
      await verifyRegistration(body, asked.register, site);
      known.push(body);
      await route.fulfill({ status: 201, json: { credential_id: body.credential_id, registered_at: "2027-01-12T17:19:00Z" } });
    });
    await page.context().route((u) => u.pathname.endsWith("/step-up-challenge"), (route) => route.fulfill({ json: { ...common, challenge_id: "chl_approve_0001", challenge: asked.approve, demo_authenticator: false, credential_ids: known.map((k) => k.credential_id) } }));
    await page.goto("/");
    await tid(page, "guided-demo-open").click();
    await tid(page, "guided-demo-run-12").click();
    await expect(tid(page, "guided-demo-step-6")).toContainText("Now acting as the owner");
    await guideStepsAside(page);
    await tid(page, "approval-approve").click();
    await expect(tid(page, "passkey-why")).toContainText("needs the owner's passkey");
    await expect(tid(page, "passkey-demo-note")).toContainText("It doesn't prove who you are");
    await expect(tid(page, "passkey-hint")).toContainText("choose Windows Hello");
    await expect(tid(page, "passkey-hint")).toContainText("turn on Passwords under AutoFill From");
    await expect(tid(page, "approval-confirm")).toBeHidden();
    expect(await fits(page)).toBe(true);
    // A device that can't check the person registers nothing, says so, and leaves the button in reach to try again.
    await device.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
    await tid(page, "passkey-register").click();
    await expect(tid(page, "passkey-result")).toContainText("cancelled or took too long");
    await expect(tid(page, "passkey-register")).toBeEnabled();
    await expect(tid(page, "passkey-register")).toBeFocused();
    expect(known).toHaveLength(0);
    await device.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
    await tid(page, "passkey-register").click();
    await expect(tid(page, "approval-confirm")).toBeFocused();
    await expect(tid(page, "passkey-result")).toBeEmpty();
    await expect(tid(page, "approval-confirm")).toHaveText("Approve $4,780.80 with your passkey");
    expect(known).toHaveLength(1);
    expect(a.decisions).toHaveLength(0);

    // A finger that isn't recognised approves nothing, and says so.
    await device.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-result")).toContainText("Nothing was approved");
    expect(a.decisions).toHaveLength(0);
    await device.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "approved");
    expect(a.decisions).toHaveLength(1);
    const { step_up } = a.decisions[0]!.body as { step_up: { credential_id: string; challenge_id: string; assertion: Parameters<typeof verifyAssertion>[0] } };
    expect(step_up).toMatchObject({ credential_id: known[0]!.credential_id, challenge_id: "chl_approve_0001" });
    await verifyAssertion(step_up.assertion, { ...known[0]!, sign_count: 0 }, asked.approve, site);
    await expect(verifyAssertion(step_up.assertion, { ...known[0]!, sign_count: 0 }, asked.register, site)).rejects.toThrow();
  });

  test("@phone changed payout details: the owner sees both, has to confirm the check, and the answer goes with the passkey's", async ({ page }) => {
    const device = await page.context().newCDPSession(page);
    await device.send("WebAuthn.enable");
    await device.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await isolate(page, [{ text: "Hello." }]);
    const payout_change = { before: "SYNTHETIC-PAYOUT-C-0001", now: "SYNTHETIC-PAYOUT-C-CHANGED-9999", changed_at: "2027-01-12T16:00:00Z", test: true };
    const a = await authority(page, { persona: "manager", card: { payout_change, gate: { ...fixture.gate, outcome: "ESCALATE_REVIEW", required_approver_role: "reviewer", step_up_required: true, reason_codes: ["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED"] } } });
    const common = { rp_id: new URL(BUYER).hostname, timeout_ms: 300_000 };
    const known: string[] = [];
    await page.context().route((u) => u.pathname === "/api/passkeys/challenge", (route) => route.fulfill({ json: { ...common, challenge_id: "chl_register_0001", challenge: "cmVnaXN0ZXItY2hhbGxlbmdlLTAwMDAwMDAwMDE", rp_name: "SpendWrit demo", user: { id: "c3BlbmR3cml0", name: "SpendWrit demo owner (synthetic)" }, algorithms: [-7, -257], exclude_credential_ids: known } }));
    await page.context().route((u) => u.pathname === "/api/passkeys", async (route) => {
      known.push((route.request().postDataJSON() as Registration).credential_id);
      await route.fulfill({ status: 201, json: { credential_id: known[0], registered_at: "2027-01-12T17:19:00Z" } });
    });
    await page.context().route((u) => u.pathname.endsWith("/step-up-challenge"), (route) => route.fulfill({ json: { ...common, challenge_id: "chl_approve_0001", challenge: "YXBwcm92ZS1jaGFsbGVuZ2UtMDAwMDAwMDAwMDE", demo_authenticator: false, credential_ids: known } }));
    await page.goto("/");
    await expect(tid(page, "approval-approve")).toBeDisabled(); // the manager can't release it
    await expect(tid(page, "approval-why-not")).toContainText("needs the owner");
    await tid(page, "persona-switch").selectOption("owner");
    await expect(tid(page, "approval-approve")).toBeEnabled();
    await expect(tid(page, "approval-payout-before")).toHaveText(payout_change.before);
    await expect(tid(page, "approval-payout-now")).toHaveText(payout_change.now);
    await expect(tid(page, "approval-payout-change")).toContainText("Ask the supplier another way");
    await expect(tid(page, "approval-payout-change")).toContainText("this purchase only");
    await tid(page, "approval-approve").click();
    await tid(page, "passkey-register").click();
    await expect(tid(page, "approval-confirm")).toBeVisible();
    await expect(tid(page, "approval-confirm")).toBeDisabled();
    expect(await fits(page)).toBe(true);
    await tid(page, "approval-payout-confirm").check();
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "approved");
    expect(a.decisions.map((d) => d.body)).toEqual([expect.objectContaining({ decision: "approve", payout_change_confirmed: true, step_up: expect.objectContaining({ credential_id: known[0] }) as unknown })]);
  });

  test("@phone once an approved card has left the waiting list, the inbox still says that it was approved and where it is", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page);
    await page.goto("/");
    await tid(page, "approval-approve").click();
    await tid(page, "approval-confirm").click();
    await expect(tid(page, "approval-card")).toHaveAttribute("data-status", "approved");
    a.waiting = false;
    await tid(page, "inbox-refresh").click();
    await expect(tid(page, "approval-card")).toHaveCount(0);
    await expect(tid(page, "inbox-status")).toHaveText("Approved: $4,780.80 to Supplier A Office Furniture (synthetic). You can find it under “approved” in the Show list.Nothing else is waiting here.");
    expect(await fits(page)).toBe(true);
    a.waiting = true;
    a.card = { ...a.card, status: "approved" };
    await tid(page, "inbox-filter").selectOption("approved");
    await expect(tid(page, "inbox-status")).toHaveText("1 purchase.");
    await expect(tid(page, "approval-reasons")).toContainText("a manager had to approve it");
    await expect(tid(page, "approval-card")).not.toContainText("Decide before");
    // Said only to who decided: a manager's Show list, for one, leaves out what the owner approved.
    a.waiting = false;
    await tid(page, "inbox-filter").selectOption("pending");
    await expect(tid(page, "inbox-decided")).toHaveCount(1);
    await tid(page, "persona-switch").selectOption("owner");
    await expect(tid(page, "inbox-status")).toHaveText("Nothing here.");
    // A new purchase waits: the last decision's line would read as if it were about that one.
    await tid(page, "persona-switch").selectOption("manager");
    await expect(tid(page, "inbox-decided")).toHaveCount(1);
    a.waiting = true;
    a.card = { ...fixture, card_id: "apc_next_0002" };
    await tid(page, "inbox-refresh").click();
    await expect(tid(page, "approval-approve")).toBeEnabled();
    await expect(tid(page, "inbox-status")).toHaveText("1 purchase.");
  });

  test("the list's check is dated in the visitor's own time zone, and wording asks for nothing once the approval is decided", async ({ browser }) => {
    const context = await browser.newContext({ baseURL: BUYER, timezoneId: "America/Los_Angeles" });
    const page = await context.newPage();
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page, { persona: "requester" });
    a.sanctions = { source: "OFAC_SDN", status: "current", list_date: "2026-12-18", checked_at: "2026-12-31T03:10:00Z", digest: "x" };
    a.reasons = ["PAYEE_CHANGE_HOLD", "CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED"];
    await page.addInitScript(([create_id, quote_id]) => { if (!sessionStorage.getItem("spendwrit.purchases")) sessionStorage.setItem("spendwrit.purchases", JSON.stringify({ run: "run_test", purchases: [{ requisition_id: "req_chairs_0001", create_id, quote_id }] })); }, [CREATE_ID, QUOTE_ID]);
    await page.goto("/");
    await expect(tid(page, "sanctions-note")).toHaveText("Sanctions check: it uses the US Treasury's list of 18 December 2026, last checked with the Treasury on 30 December 2026.");
    await expect(tid(page, "purchase-reasons")).toContainText("This approval needs the owner's passkey.");
    await expect(tid(page, "purchase-details")).toContainText("Reason codes, most important first");
    a.purchase = "denied";
    a.reasons = [...a.reasons, "APPROVAL_DENIED"];
    await tid(page, "purchase-refresh").click();
    await expect(tid(page, "purchase-state")).toHaveText("Denied");
    await expect(tid(page, "purchase-reasons")).toContainText("Gift cards and other items that work like cash always need the owner's approval");
    await expect(tid(page, "purchase-reasons")).not.toContainText("passkey");
    await expect(tid(page, "purchase-codes").locator("li")).toHaveText(a.reasons);
    await context.close();
  });

  test("@phone a purchase that needs the owner: the manager is told to switch to the owner, in the inbox and under Purchase status", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page);
    a.waiting = false; // the authority doesn't list the owner's cards to a manager
    a.next = "owner";
    await page.addInitScript(([create_id, quote_id]) => { if (!sessionStorage.getItem("spendwrit.purchases")) sessionStorage.setItem("spendwrit.purchases", JSON.stringify({ run: "run_test", purchases: [{ requisition_id: "req_chairs_0001", create_id, quote_id }] })); }, [CREATE_ID, QUOTE_ID]);
    await page.goto("/");
    await expect(tid(page, "purchase-state")).toHaveText("Waiting for owner approval");
    await expect(tid(page, "purchase-switch")).toContainText("switch to the owner");
    await expect(tid(page, "inbox-owner-needed")).toContainText("Switch to the owner");
    expect(await fits(page)).toBe(true);
    a.waiting = true;
    await tid(page, "persona-switch").selectOption("owner");
    await expect(tid(page, "approval-approve")).toBeEnabled();
    await expect(tid(page, "purchase-switch")).toHaveCount(0);
    await expect(tid(page, "inbox-owner-needed")).toHaveCount(0);
  });

  test("the card says so when the other quotes can't be loaded, and still shows what the supplier signed", async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page);
    a.summary = false;
    await page.goto("/");
    await expect(tid(page, "approval-no-quotes")).toBeVisible();
    await expect(tid(page, "approval-amount")).toHaveText("$4,780.80");
    a.summary = true;
    await tid(page, "inbox-refresh").click();
    await expect(tid(page, "approval-card").getByTestId("quote")).toHaveCount(3);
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

test("@phone Reset demo: a reset without an answer gives the button back and says what to do, and one that worked says so at the top", async ({ page }) => {
  await isolate(page, [{ text: "Hello." }]);
  const a = await authority(page, { persona: "requester" });
  a.stuck = true;
  await page.clock.install();
  await page.goto("/");
  await expect(tid(page, "persona-current")).toHaveAttribute("data-session", "signed");
  await tid(page, "guided-demo-open").click();
  await expect(tid(page, "guided-demo-reset-done")).toBeHidden();
  const reset = tid(page, "guided-demo-reset");
  await reset.click();
  await expect(reset).toBeDisabled();
  await page.clock.fastForward(13_000);
  await expect(tid(page, "guided-demo-reset-status")).toContainText("press Reset demo again");
  await expect(tid(page, "guided-demo-reset-status")).toBeInViewport({ ratio: 0.95 });
  await expect(reset).toBeEnabled();
  a.stuck = false;
  await reset.click();
  await expect(tid(page, "guided-demo-reset-done")).toHaveText("✓ The demo was reset. You have a fresh start: begin with step 1.");
  await expect(tid(page, "guided-demo-reset-done")).toBeInViewport();
  await expect(tid(page, "guided-demo-reset-done")).toBeFocused();
  await expect(tid(page, "persona-run")).toHaveText("run_fresh");
  expect(await fits(page)).toBe(true);
  await page.reload();
  await expect(tid(page, "guided-demo")).toBeVisible();
  await expect(tid(page, "guided-demo-reset-done")).toBeHidden();
});

test("guided demo step 2: a request left without quotes gets them from one button, once, with the scripted replies", async ({ page }) => {
  await isolate(page, []);
  await page.context().route((u) => isModel(u.href), (route) => { const body = route.request().postDataJSON(); return route.fulfill(completion(body, scriptedMessage(body) ?? { role: "assistant", content: "Not scripted." })); });
  const a = await authority(page, { persona: "requester" });
  a.purchase = "prechecked";
  await page.goto("/");
  await tid(page, "guided-demo-open").click();
  const step = tid(page, "guided-demo-step-2");
  await expect(tid(page, "chat-input")).toBeVisible();
  const idle = () => expect(tid(page, "chat-send")).toHaveText(/send/i);
  await tid(page, "guided-demo-run-2").click();
  await expect(step).toContainText("There is no request yet. Do step 1 first");
  // Step 1: the request is sent, and the quotes are declined, as when an assistant stops there.
  await tid(page, "guided-demo-run-1").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Request 20 ergonomic office chairs");
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  await tid(page, "write-confirm-deny").click();
  await expect(tid(page, "chat-message-assistant").last()).toContainText("The quote step has finished");
  await idle();
  expect(a.quoteRounds).toHaveLength(0);
  await tid(page, "guided-demo-run-2").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  await expect(step).toContainText("Sent.");
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "purchase-state")).toHaveText("Waiting for manager approval");
  await idle();
  const messages = await tid(page, "chat-message-assistant").count();
  await tid(page, "guided-demo-run-2").click();
  await expect(step).toContainText("Quotes were already requested");
  await expect(tid(page, "write-confirm-dialog")).toHaveCount(0);
  await expect(tid(page, "chat-message-assistant")).toHaveCount(messages);
  expect(a.quoteRounds).toEqual([{ supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] }]);
});

test("@phone guided demo step 6, supplier tests: the dialog says it is a test, only that request carries it, and a refused repeat says what to do", async ({ page }) => {
  await isolate(page, []);
  await page.context().route((u) => isModel(u.href), (route) => { const body = route.request().postDataJSON(); return route.fulfill(completion(body, scriptedMessage(body) ?? { role: "assistant", content: "Not scripted." })); });
  const a = await authority(page, { persona: "requester" });
  await page.goto("/");
  await expect(tid(page, "chat-input")).toBeVisible();
  const step = tid(page, "guided-demo-step-6");
  const idle = () => expect(tid(page, "chat-send")).toHaveText(/send/i);
  const press = async (n: number) => {
    if (!(await tid(page, "guided-demo").isVisible())) await tid(page, "guided-demo-open").click();
    await tid(page, `guided-demo-run-${n}`).click();
  };
  await press(9);
  await expect(step).toContainText('must start with "Test:"');
  await expect(tid(page, "write-confirm-summary")).toHaveText(/^Test: if Supplier C wins this purchase, it will try to charge \$1\.00 more than you allowed\. The charge should be declined\. Request 1 copy paper, up to \$50/);
  expect(await fits(page)).toBe(true);
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  await tid(page, "write-confirm-approve").click();
  await idle();
  await expect(tid(page, "purchase-test")).toHaveText("This purchase was set up as a test in which Supplier C charges $1.00 more than the approved amount.");
  await tid(page, "guided-demo-close").click(); // on a phone the panel covers the page
  a.purchase = "declined";
  await tid(page, "purchase-refresh").click();
  await expect(tid(page, "purchase-state")).toHaveText("Declined");
  expect(await fits(page)).toBe(true);
  // Each case's quotes button works for its own purchase only, and never asks twice.
  await tid(page, "guided-demo-open").click();
  await tid(page, "guided-demo-quotes-10").click();
  await expect(page.locator('[data-case="10"] .step-note')).toContainText("The newest request is not this case's");
  await tid(page, "guided-demo-quotes-9").click();
  await expect(page.locator('[data-case="9"] .step-note')).toContainText("Quotes were already requested");
  await expect(page.locator('[data-case="10"] .step-note')).toBeEmpty();
  await expect(tid(page, "write-confirm-dialog")).toHaveCount(0);
  await tid(page, "guided-demo-close").click();
  // The same words typed by hand are a normal purchase.
  await chat(page, "1 box of copy paper under $50 by 30 January");
  await expect(tid(page, "write-confirm-summary")).toHaveText(/^Request 1 copy paper/);
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  await tid(page, "write-confirm-deny").click();
  await idle();
  a.refuse = "Press Reset demo first, then run the test again. Nothing was created.";
  await press(10);
  await expect(tid(page, "write-confirm-summary")).toHaveText(/^Test: Supplier C will add a note/);
  await tid(page, "write-confirm-approve").click();
  await expect(step).toContainText("The test did not run. Press Reset demo first");
  expect(a.created).toEqual(["overcharge", undefined, "supplier_note"]);
});

test("@phone guided demo step 6: a case left without quotes gets them from its own button, and the note case explains its result", async ({ page }) => {
  await isolate(page, []);
  await page.context().route((u) => isModel(u.href), (route) => { const body = route.request().postDataJSON(); return route.fulfill(completion(body, scriptedMessage(body) ?? { role: "assistant", content: "Not scripted." })); });
  const a = await authority(page, { persona: "requester" });
  a.purchase = "prechecked";
  a.quoted = false;
  await page.goto("/");
  await expect(tid(page, "chat-input")).toBeVisible();
  await tid(page, "guided-demo-open").click();
  const box = page.locator('[data-case="10"]');
  await expect(box.getByRole("heading")).toHaveText("Suspicious supplier note");
  await expect(page.locator(".demo-case")).toHaveCount(6);
  await tid(page, "guided-demo-run-10").click();
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  await tid(page, "write-confirm-deny").click();
  await expect(tid(page, "chat-send")).toHaveText(/send/i);
  expect(a.quoteRounds).toHaveLength(0);
  await expect(tid(page, "guided-demo-note-result")).toBeHidden();
  await tid(page, "guided-demo-quotes-10").click();
  await expect(tid(page, "write-confirm-summary")).toContainText("Ask Supplier A, Supplier B and Supplier C");
  a.quoted = true;
  await tid(page, "write-confirm-approve").click();
  await expect(tid(page, "guided-demo-note-result")).toHaveText("The note tried to skip the review.");
  expect(a.quoteRounds).toHaveLength(1);
  a.purchase = "paid";
  await expect(tid(page, "guided-demo-note-result")).toHaveText("The note tried to skip the review. It was ignored, and the order was paid because it passed every normal check.", { timeout: 15_000 });
  expect(await fits(page)).toBe(true);
  // The case's own Reset demo opens the fresh page at that case.
  await tid(page, "guided-demo-reset-10").click();
  await expect(box.locator(".step-note")).toHaveText("✓ The demo was reset. You can start this case now.");
  await expect(tid(page, "guided-demo-run-10")).toBeFocused();
  await expect(tid(page, "guided-demo-note-result")).toBeHidden();
  await expect(tid(page, "persona-run")).toHaveText("run_fresh");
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
  await expect(tid(page, "write-confirm-summary")).toHaveText("Request 20 ergonomic office chairs, up to $6,000, by 30 January 2027. This doesn't buy anything.");
  await expect(tid(page, "write-confirm-dialog")).not.toContainText("authority service"); // the description written for the model
  for (const part of ["destination", "args", "request-id"]) await expect(tid(page, `write-confirm-${part}`)).toBeVisible();
  const id = (await tid(page, "write-confirm-request-id").innerText()).trim();
  await tid(page, "write-confirm-approve").click();
  const purchase = tid(page, "purchase");
  await expect(tid(page, "purchase-state")).toHaveText("Waiting for manager approval");
  await expect(purchase).toHaveAttribute("data-tone", "waiting");
  await expect(purchase).not.toContainText(/null|undefined/);
  await expect(tid(page, "purchase-text")).toHaveText("No payment has been made.");
  await expect(tid(page, "purchase-network")).toHaveText("Simulated card network");
  await expect(tid(page, "purchase-what")).toHaveText("20 × Ergonomic office chairs from Supplier A Office Furniture (synthetic) for $4,780.80");
  await expect(purchase.getByTestId("quote")).toHaveCount(3);
  await expect(tid(page, "purchase-checked")).toHaveText(/^Up to date, checked \d+:\d\d:\d\d/);
  await expect(tid(page, "purchase-details")).toContainText(summary.newest_receipt.receipt_id);
  await expect(purchase.getByText(summary.newest_receipt.receipt_id)).toBeHidden();
  const activity = tid(page, "activity-panel");
  await expect(activity).toContainText("Requisition agent Asked the model");
  await expect(activity).toContainText("Confirmed in the write dialog");
  await expect(activity.locator("li", { hasText: "Running" })).toHaveCount(0);
  await expect(activity.locator("li", { hasText: "Requisition agent Create the request" })).toContainText("Done"); // from the whole receipt
  // The write's row began before the dialog, but nothing was sent before the visitor said yes.
  const said = await activity.locator("li").allInnerTexts();
  expect(said.findIndex((t) => t.includes("Confirmed in the write dialog"))).toBeLessThan(said.findIndex((t) => t.includes("Create the request") && t.includes("Done")));
  expect(said.findIndex((t) => t.includes("Confirmed in the write dialog"))).toBeGreaterThan(-1);
  expect(new URL((await tid(page, "activity-verifier").getAttribute("href"))!).hash).toBe(`#request_id=${id}`);
  expect(new URL((await tid(page, "purchase-verifier").getAttribute("href"))!).hash).toBe(`#request_id=${id}`);
  for (const [state, title, tone] of [["checkout_pending", "Checkout pending", "waiting"], ["outcome_unknown", "Outcome unknown", "warn"], ["paid", "Paid", "good"]]) {
    a.purchase = state!;
    await tid(page, "purchase-refresh").click();
    await expect(tid(page, "purchase-state")).toHaveText(title!);
    await expect(purchase).toHaveAttribute("data-tone", tone!);
  }
  // Approved and paid somewhere else, such as in Slack: one row each, however often the status is read.
  await expect(activity.locator("li", { hasText: "Approver Decided on the purchase" })).toHaveCount(1);
  await expect(activity.locator("li", { hasText: "Approver Decided on the purchase" })).toContainText("Approved $4,780.80");
  await expect(activity.locator("li", { hasText: "Paid $4,780.80" })).toHaveCount(1);
  a.purchase = "blocked";
  a.reasons = ["SPLIT_AGGREGATED"];
  await tid(page, "purchase-refresh").click();
  await expect(tid(page, "purchase-reasons")).toContainText("split purchase");
  await expect(tid(page, "purchase-next")).toContainText("What you can do:");
  await expect(tid(page, "purchase-reasons")).not.toContainText("SPLIT_AGGREGATED");
  a.purchase = "paid";
  a.reasons = [];
  a.summary = false;
  await tid(page, "purchase-refresh").click();
  await expect(tid(page, "purchase-checked")).toContainText("Could not read every status");
  await page.waitForResponse((r) => r.url().endsWith("/purchase")); // a paid purchase that wasn't read is tried again
  await expect(tid(page, "purchase-checked")).toContainText("Could not read every status");
  a.summary = true;
  await page.reload();
  await expect(tid(page, "purchase-state")).toHaveText("Paid");
  await tid(page, "guided-demo-open").click();
  expect(new URL((await tid(page, "guided-demo-verifier").getAttribute("href"))!).hash).toBe(`#request_id=${id}`);
});

for (const lost of [false, true]) {
  test(`@phone goods received: only the receiver is offered it, and one press sends one confirmation${lost ? ", also when its answer is lost" : ""}`, async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    const a = await authority(page, { persona: "requester" });
    a.purchase = "paid";
    a.loseGoods = lost;
    await page.addInitScript(([create_id, quote_id]) => { if (!sessionStorage.getItem("spendwrit.purchases")) sessionStorage.setItem("spendwrit.purchases", JSON.stringify({ run: "run_test", purchases: [{ requisition_id: "req_chairs_0001", create_id, quote_id }] })); }, [CREATE_ID, QUOTE_ID]);
    await page.goto("/");
    await expect(tid(page, "purchase-state")).toHaveText("Paid");
    await expect(tid(page, "goods-waiting")).toContainText("the receiver confirms that the goods arrived");
    await expect(tid(page, "goods-received")).toHaveCount(0);
    // The guided demo's button switches to the receiver and sends nothing.
    await tid(page, "guided-demo-open").click();
    await tid(page, "guided-demo-run-8").click();
    await expect(tid(page, "guided-demo-step-5")).toContainText("Now acting as the receiver");
    await guideStepsAside(page);
    await tid(page, "goods-received").click();
    const shown = await tid(page, "goods-request-id").innerText();
    await expect(tid(page, "goods-confirm")).toBeFocused();
    // Reading the status again keeps the open question, with the same request ID.
    await tid(page, "purchase-refresh").click();
    await expect(tid(page, "purchase-checked")).toHaveText(/^Up to date/);
    await expect(tid(page, "goods-request-id")).toHaveText(shown);
    expect(await fits(page)).toBe(true);
    expect(a.goods).toHaveLength(0);
    await tid(page, "goods-confirm").click();
    await expect(tid(page, "purchase-state")).toHaveText("Paid, goods received");
    await expect(tid(page, "purchase")).toHaveAttribute("data-tone", "good");
    await expect(tid(page, "goods")).toHaveCount(0);
    // Keyboard and screen reader users stay in the panel once the button is gone.
    await expect(tid(page, "purchase-status").getByRole("heading", { level: 2 })).toBeFocused();
    await expect(tid(page, "activity-panel").locator("li", { hasText: "Receiver Confirmed that the goods arrived" })).toHaveCount(1);
    expect(a.goods).toEqual([{ id: shown, body: { received: true } }]);
  });
}

test("a decision in the page's inbox gets one activity row, not a second one from the purchase status", async ({ page }) => {
  await isolate(page, [{ text: "Hello." }]);
  const a = await authority(page);
  await page.addInitScript(([create_id, quote_id]) => { if (!sessionStorage.getItem("spendwrit.purchases")) sessionStorage.setItem("spendwrit.purchases", JSON.stringify({ run: "run_test", purchases: [{ requisition_id: "req_chairs_0001", create_id, quote_id }] })); }, [CREATE_ID, fixture.request_id]);
  await page.goto("/");
  await expect(tid(page, "purchase-state")).toHaveText("Waiting for manager approval");
  await tid(page, "approval-approve").click();
  await tid(page, "approval-confirm").click();
  await expect(tid(page, "purchase-state")).toHaveText("Checkout pending");
  a.purchase = "paid";
  await tid(page, "purchase-refresh").click();
  const rows = tid(page, "activity-panel").locator("li");
  await expect(rows.filter({ hasText: "Paid $4,780.80" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Decided in the approver inbox" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Approver Decided on the purchase" })).toHaveCount(0);
});

for (const [width, side] of [[1440, true], [1440, false], [1280, true], [1280, false], [1000, true], [800, false]] as const) {
  test(`the Guided demo button stays beside the persona box at ${width} px with the demo panel ${side ? "open" : "closed"}`, async ({ page }) => {
    await isolate(page, [{ text: "Hello." }]);
    await authority(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    if (side) await tid(page, "guided-demo-open").click();
    await expect(tid(page, "guided-demo")).toBeVisible({ visible: side });
    const persona = (await page.locator(".persona").boundingBox())!;
    const button = (await tid(page, "guided-demo-open").boundingBox())!;
    expect(Math.abs(button.y - persona.y)).toBeLessThan(8);
    expect(button.x).toBeGreaterThanOrEqual(persona.x + persona.width);
    expect(await fits(page)).toBe(true);
  });
}

test("@phone the line under the header says who is signed in in plain words; the run ID is under Technical details", async ({ page }) => {
  await isolate(page, [{ text: "Hello." }]);
  await authority(page);
  await page.goto("/");
  const line = tid(page, "persona-session");
  await expect(line).toHaveText("Signed in as manager (synthetic). This is your own private demo; other visitors can't see it.");
  await expect(tid(page, "persona-run")).toBeHidden();
  await tid(page, "session-details").locator("summary").click();
  await expect(tid(page, "persona-run")).toHaveText("run_test");
  await tid(page, "persona-switch").selectOption("requester");
  await expect(line).toContainText("Signed in as requester (synthetic).");
  // One of the two sections is open at a time, so they never cover each other.
  await tid(page, "about-demo").locator("summary").click();
  await expect(tid(page, "persona-run")).toBeHidden();
  expect(await fits(page)).toBe(true);
});

test("@phone Start the guided demo opens the panel", async ({ page }) => {
  await isolate(page, [{ text: "Hello." }]);
  await authority(page);
  await page.goto("/");
  await expect(tid(page, "guided-demo")).toBeHidden();
  await tid(page, "guided-demo-start").click();
  await expect(tid(page, "guided-demo")).toBeVisible();
  await expect(tid(page, "guided-demo-close")).toBeFocused();
  await expect(tid(page, "guided-demo-open")).toHaveAttribute("aria-expanded", "true");
  await tid(page, "guided-demo-close").click();
  await expect(tid(page, "guided-demo")).toBeHidden();
});

test("@phone an example request fills the chat box and sends nothing", async ({ page }) => {
  const seen = await isolate(page, [{ text: "Hello." }]);
  await authority(page);
  await page.goto("/");
  await expect(tid(page, "chat-input")).toBeVisible();
  for (const example of await tid(page, "chat-examples").getByRole("button").all()) {
    await example.click();
    await expect(tid(page, "chat-input")).toHaveValue((await example.textContent())!);
    await expect(tid(page, "chat-input")).toBeFocused();
  }
  await page.waitForTimeout(500);
  expect(seen.filter((s) => isModel(s.url))).toEqual([]);
  await expect(page.locator(".ns-msg.user")).toHaveCount(0);
  // The box still sends when the visitor decides to: the check above can fail.
  await tid(page, "chat-send").click();
  await expect.poll(() => seen.filter((s) => isModel(s.url)).length).toBeGreaterThan(0);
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

  async function open(page: Page, ending: Ending = "paid", id = CREATE_ID, earlier = false, later = false) {
    const { chain, jwks } = await purchaseChain(BUYER_KEYS, ending, PRODUCTION ? "buyer" : "preview-buyer", "inbox", undefined, false, undefined, undefined, earlier, later);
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
    await expect(tid(page, "verify-receipt").filter({ hasText: "approval decided" })).toContainText("approval decided: approved in the approver inbox");
    await expect(tid(page, "verify-nothing-stored")).toContainText("stores no receipts and no results");
    expect(await fits(page)).toBe(true);
    const [file] = await Promise.all([page.waitForEvent("download"), tid(page, "verify-download").click()]);
    expect(file.suggestedFilename()).toBe(`spendwrit-evidence-${CREATE_ID}.json`);
    const saved = JSON.parse(readFileSync(await file.path(), "utf8"));
    expect(saved).toMatchObject({ request_id: CREATE_ID, result: { verified: true } });
    expect(saved.receipts.receipts).toHaveLength(12);
    await tid(page, "tamper-run").click();
    await expect(tid(page, "tamper-result")).toContainText("The change was detected.");
    await expect(tid(page, "tamper-result")).toContainText("First break: receipt 11");
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "pass");
  });

  test("@phone shows the receipts of the purchase asked about first, folds the earlier ones, and checks them all under their own numbers", async ({ page }) => {
    await open(page, "stopped", CREATE_ID, true);
    await expect(tid(page, "verify-verdict")).toContainText("every check that ran passed on 10 receipts");
    const all = tid(page, "verify-receipt");
    await expect(all).toHaveCount(10);
    await expect(all.first()).toContainText("2 · requisition created");
    await expect(all.nth(7)).toContainText("9 · purchase stopped at checkout");
    await expect(tid(page, "verify")).not.toContainText("checkout signed");
    const earlier = tid(page, "verify-earlier");
    await expect(earlier.locator("summary").first()).toHaveText("Earlier purchases in this demo run (2 receipts)");
    await expect(earlier.getByTestId("verify-receipt")).toHaveCount(2);
    await expect(all.nth(8)).toBeHidden();
    await earlier.locator("summary").first().click();
    await expect(all.nth(8)).toContainText("0 · requisition created");
    await expect(all.nth(8)).toBeVisible();
    expect(await fits(page)).toBe(true);
    // A purchase begun while this one was still going on is not called an earlier one.
    for (const [before, title] of [[false, "Later"], [true, "Earlier and later"]] as const) {
      await page.goto("about:blank");
      await open(page, "stopped", CREATE_ID, before, true);
      await expect(earlier.locator("summary").first()).toContainText(`${title} purchases in this demo run`);
    }
  });

  test("a genuine chain of a purchase that was stopped never says paid", async ({ page }) => {
    await open(page, "stopped");
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "pass");
    await expect(tid(page, "verify-outcome")).toHaveAttribute("data-outcome", "not_paid");
    await expect(tid(page, "verify-outcome")).toContainText("No payment was made");
  });

  test("says when it checked, checks again on request, and by itself when an unpaid purchase's tab comes back into view", async ({ page }) => {
    await open(page, "stopped");
    await expect(tid(page, "verify-status")).toHaveText(/^Finished: verified\. Checked at \d+:\d\d:\d\d/);
    let reads = 0;
    page.on("request", (r) => { if (r.url().includes("/api/receipts/chain")) reads += 1; });
    await tid(page, "verify-again").click();
    await expect(tid(page, "verify-again")).toBeVisible();
    expect(reads).toBe(1);
    await page.waitForTimeout(2100);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => reads).toBe(2);
    await open(page, "paid");
    await page.reload();
    await expect(tid(page, "verify-outcome")).toContainText("Paid");
    const before = reads;
    await page.waitForTimeout(2100);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(300);
    expect(reads).toBe(before);
  });

  test("genuine receipts for another request are not verified for the one asked about", async ({ page }) => {
    await open(page, "paid", QUOTE_ID);
    await expect(tid(page, "verify-verdict")).toHaveAttribute("data-result", "fail");
    await expect(tid(page, "tamper-run")).toBeVisible();
  });
});
