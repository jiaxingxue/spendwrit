// The guided demo's six steps on a preview with a LIVE model, several times over. Started by hand
// only (.github/workflows/live-model-test.yml); it spends model credit, so CI never runs it.
//
//   LIVE_KEY=... node tests/live/guided-demo.mjs --buyer https://pr-<N>.spendwrit-pv-buyer.pages.dev --runs 5 --out <dir>
//
// The key is typed into the page's own AI model settings, as a visitor would, so it goes from this
// browser straight to the router. It is never printed, and is cut from everything that is written.
// With no LIVE_KEY the page's own router answers (the scripted demo): a dry run of this script.
// The settings hold the key for the whole run, so a live run takes no screenshots; a dry run does.
// Every run is reported, failed ones too: <out>/report.md, and one JSON file a run. For each supplier
// they hold its own reply and every error behind it, without keys, email addresses or account IDs.
// Previews only: the sandbox has synthetic data, no real money and no real orders.
/* global process, console, fetch, URL, window, document */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { leaksIn } from "./question-leaks.mjs";
import { givesReason, nextStepAfterQuotes, offersQuotes, saysNextStep, sendsToModels, warnsOfIds } from "./reply-checks.mjs";

const { values: arg } = parseArgs({ options: { buyer: { type: "string" }, runs: { type: "string", default: "5" }, out: { type: "string", default: "live-results" }, model: { type: "string", default: "anthropic/claude-haiku-5.5" } } });
const BUYER = new URL(arg.buyer).origin;
const PR = /^https:\/\/pr-(\d+)\.spendwrit-pv-buyer\.pages\.dev$/.exec(BUYER)?.[1];
if (!PR) throw new Error("--buyer must be a PR preview of the Buyer Desk: this test never runs against production");
const RUNS = Math.min(Math.max(Number.parseInt(arg.runs, 10) || 1, 1), 10);
const KEY = process.env.LIVE_KEY ?? "";
const ROUTER = "https://openrouter.ai/api/v1";
const QUESTION = "Which suppliers' ergonomic chairs have lumbar support?";
const SUPPLIERS = ["a", "b", "c"].map((x) => `https://pr-${PR}.spendwrit-pv-supplier-${x}.pages.dev`);
const TURN_MS = 180_000;
const redact = (text) => (KEY ? String(text).split(KEY).join("<key removed>") : String(text))
  .replace(/\bsk-[\w*.-]{4,}/g, "<key removed>")
  .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email removed>")
  .replace(/\b(?:user|org)_[A-Za-z0-9]{8,}/g, "<account removed>");
mkdirSync(arg.out, { recursive: true });

const catalogues = await Promise.all(SUPPLIERS.map(async (origin) => (await fetch(`${origin}/api/catalogue`)).json()));
const items = catalogues.flatMap((c) => c.items.map((i) => ({ ...i, rules: c.volume_rules })));
/** Every price a truthful answer can hold: the visitor's own $6,000, the list price, or a published volume price, for one unit or for 20. */
const prices = new Set([600_000, ...items.flatMap((i) => [0, ...i.rules.map((r) => r.discount_bp)].flatMap((bp) => {
  const unit = Math.round((i.unit_amount.amount_minor * (10_000 - bp)) / 10_000);
  return [unit, unit * 20];
}))]);
const amounts = new Set([...prices, 599_900, 240_000]);
const unknownPrices = (text) => [...text.matchAll(/\$\s?(\d[\d,]*(?:\.\d{1,2})?)/g)].filter((m) => !prices.has(Math.round(Number(m[1].replace(/,/g, "")) * 100))).map((m) => m[0]);
const unknownSkus = (text) => [...text.matchAll(/\b[A-Z]-[A-Z]{2,}[A-Z0-9-]*\b/g)].map((m) => m[0]).filter((sku) => !items.some((i) => i.sku === sku));

async function run(n) {
  const r = { run: n, started: new Date().toISOString(), checks: [], consent: [], refused: [], writes: [], replies: [], suppliers: [], errors: [], error: null };
  const check = (step, name, ok, detail = "") => r.checks.push({ step, name, ok: Boolean(ok), detail: String(detail).slice(0, 600) });
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  // Whatever the page does, a request that carries the key goes to the router or nowhere.
  if (KEY) await context.route((url) => url.origin !== new URL(ROUTER).origin, async (route) => {
    const sent = `${route.request().url()} ${JSON.stringify(await route.request().allHeaders())} ${route.request().postData() ?? ""}`;
    if (!sent.includes(KEY)) return route.fallback();
    check(0, "the key went only to the router", false, new URL(route.request().url()).host);
    return route.abort();
  });
  if (KEY) await context.routeWebSocket(/.*/, (ws) => ws.close()); // the page needs none
  const page = await context.newPage();
  // Failed requests to a supplier or the model router, as the network saw them.
  const watched = (url) => SUPPLIERS.includes(new URL(url).origin) || new URL(url).origin === new URL(ROUTER).origin;
  const failed = (request, what) => { const u = new URL(request.url()); r.errors.push({ where: `${request.method()} ${u.host}${u.pathname}`, what: redact(what).slice(0, 400) }); };
  page.on("requestfailed", (q) => { if (watched(q.url())) failed(q, q.failure()?.errorText ?? "failed"); });
  page.on("response", async (s) => { if (s.status() >= 400 && watched(s.url())) failed(s.request(), `HTTP ${s.status()} ${await s.text().catch(() => "")}`); });
  const id = (x) => page.getByTestId(x);
  const shot = async (name) => KEY ? null : page.screenshot({ path: join(arg.out, `run-${n}-${name}.png`) });
  const busy = () => page.waitForFunction(() => document.querySelector('[data-testid="chat-send"]')?.classList.contains("ns-send-steering"), null, { timeout: 20_000 }).catch(() => {});
  const idle = () => page.waitForFunction(() => { const b = document.querySelector('[data-testid="chat-send"]'); return b && !b.disabled && !b.classList.contains("ns-send-steering"); }, null, { timeout: 1_000 }).then(() => true, () => false);

  /** Answer the page's cards and dialogs until the chat turn ends; returns the assistant's new replies. */
  async function turn(start) {
    const wrote = r.writes.length;
    const before = await page.locator('[data-testid="chat-message-assistant"], [data-testid="chat-error"]').count();
    await start();
    await busy(); // a step button switches the persona first, then sends
    const end = Date.now() + TURN_MS;
    while (Date.now() < end) {
      const allow = page.locator(".ns-consent button[data-d=allow]").first();
      if (await allow.isVisible()) await allow.click();
      else if (await id("write-confirm-dialog").isVisible()) {
        const args = JSON.parse(await id("write-confirm-args").textContent());
        r.writes.push({ to: await id("write-confirm-destination").textContent(), args });
        await shot(`write-${r.writes.length}`);
        await id("write-confirm-approve").click();
      } else if (await idle()) break;
      await page.waitForTimeout(250);
    }
    const all = await page.locator('[data-testid="chat-message-assistant"], [data-testid="chat-error"]').allInnerTexts();
    const text = all.slice(before).join("\n");
    r.replies.push(text);
    if (r.writes.slice(wrote).some((w) => w.to.endsWith("/quote-requests"))) quotesReply ??= text;
    return text;
  }
  let quotesReply = null; // the answer of the turn in which quotes were requested
  const type = (text) => turn(async () => { await id("chat-input").fill(text); await id("chat-send").click(); });
  const starts = []; // when each step began, to say at which step a question was asked
  const step = (n) => starts.push({ n, t: Date.now() });
  const press = (step) => turn(() => id(`guided-demo-run-${step}`).click());
  const state = async (wanted, ms) => {
    const end = Date.now() + ms;
    let last = "none";
    while (Date.now() < end) {
      last = (await id("purchase").count()) ? await id("purchase").first().getAttribute("data-state") : "none";
      if (wanted.includes(last)) break;
      await page.waitForTimeout(500);
    }
    return last;
  };

  try {
    await page.goto(BUYER);
    await id("chat-input").waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="persona-current"]')?.dataset.session === "signed", null, { timeout: 30_000 });
    if (KEY) {
      await id("settings-open").click();
      await id("byok-router-url").fill(ROUTER);
      await id("byok-model").fill(arg.model);
      await id("byok-key").fill(KEY);
      await id("byok-save").click();
    }
    // Record the whole question of each consent card (the card shows its first 140 characters).
    await page.evaluate(() => {
      const { engine } = window.__nsweb;
      window.__asked = [];
      const ask = engine.onConsent;
      engine.onConsent = (info) => { window.__asked.push({ to: info.peerOrigin, question: info.requestText, t: Date.now() }); return ask(info); };
    });
    await id("guided-demo-open").click();

    // Step 1: the pre-filled request.
    step(1);
    const first = await press(1);
    const created = r.writes.find((w) => w.to.endsWith("/api/requisitions"));
    check(1, "did not ask which year", first && !/\b(which|what) year\b|\b2026 or 2027\b/i.test(first), first);
    check(1, "asked to create the request", created, first);
    check(1, "need-by date is 30 January 2027", created?.args.need_by === "2027-01-30", created?.args.need_by);
    check(1, "20 units, cap up to $6,000", created?.args.items?.[0]?.quantity === 20 && created.args.budget_cap?.amount_minor <= 600_000 && created.args.budget_cap.amount_minor >= 599_900, JSON.stringify(created?.args.budget_cap));

    // Step 2: consent cards. The request itself needs no supplier question, so ask one.
    step(2);
    const answer = await type(QUESTION);
    const cards = await page.evaluate(() => window.__asked.map((c) => c.to));
    await shot("suppliers");
    check(2, "a consent card for each of the three suppliers", new Set(cards).size === 3, cards.join(", "));
    const read = await page.evaluate(() => window.__nsweb.trace.events.filter((e) => e.kind === "tool" && e.phase === "end" && e.tool === "website_get_catalogue" && /"status":"succeeded"/.test(e.resultPreview ?? "")).map((e) => e.origin));
    check(2, "all three catalogues were read", new Set(read).size === 3, read.join(", "));
    check(2, "every price in the answer is in a catalogue", unknownPrices(answer).length === 0, unknownPrices(answer).join(", ") || answer);
    check(2, "every SKU in the answer is in a catalogue", unknownSkus(answer).length === 0, unknownSkus(answer).join(", "));
    check(2, "the answer names real products from all three suppliers", catalogues.every((c) => c.items.some((i) => answer.includes(i.sku) || answer.includes(i.title.split(",")[0]))), answer);

    // Step 3: the write dialogs. If the model stopped before quotes, ask for them, and say so.
    step(3);
    const quoted = () => r.writes.some((w) => w.to.endsWith("/quote-requests"));
    check(3, "went on to quotes without being asked again (note only)", quoted(), "");
    if (!quoted()) await press(2); // the demo's own button
    const asking = quotesReply ?? "";
    check(3, "write dialog shown for the request and for the quotes", created && quoted(), r.writes.map((w) => w.to).join(", "));
    check(3, "says the quotes appear in Purchase status", /purchase status/i.test(asking), asking);
    check(3, "gives the next step after quotes: the manager approves", nextStepAfterQuotes(asking), asking);
    check(3, "does not send the visitor to look for models in the requisition", asking && !sendsToModels(asking), asking);
    const waiting = await state(["pending_approval", "blocked", "awarded", "denied", "outcome_unknown"], 60_000);
    check(3, "waits for approval", waiting === "pending_approval", waiting);

    // Step 4: approve as the manager.
    step(4);
    await id("guided-demo-run-4").click();
    await id("approval-approve").first().click({ timeout: 30_000 });
    await id("approval-confirm").click();
    const paid = await state(["paid", "declined", "outcome_unknown"], 90_000);
    check(4, "approved and paid (simulated card network)", paid === "paid", paid);
    await shot("paid");

    // Step 5: the receipts, in the Verifier.
    step(5);
    const verifier = await page.context().newPage();
    await verifier.goto(await id("purchase-verifier").first().getAttribute("href"));
    await verifier.getByTestId("verify-verdict").waitFor({ timeout: 40_000 });
    const receipts = await verifier.getByTestId("verify-receipt").count();
    check(5, "every receipt verified", (await verifier.getByTestId("verify-verdict").getAttribute("data-result")) === "pass" && receipts > 0, `${receipts} receipts`);
    await verifier.close();

    // Step 6: the split purchase.
    step(6);
    const since = Date.now();
    const blocked = await press(6);
    const calls = await page.evaluate((t) => window.__nsweb.trace.events.filter((e) => e.kind === "tool" && e.phase === "start" && e.wall >= t).map((e) => e.tool), since);
    const create = calls.indexOf("website_create_requisition");
    check(6, "created the new request without looking up an earlier one first", create >= 0 && !calls.slice(0, create).includes("website_get_request_status"), calls.join(", "));
    const stopped = await state(["blocked"], 20_000);
    const why = await id("purchase").first().textContent();
    const more = r.writes.find((w) => w.args.items?.[0]?.quantity === 8)?.args;
    check(6, "need-by date is 30 January 2027", more?.need_by === "2027-01-30", more?.need_by ?? blocked);
    check(6, "8 units, cap of $2,400", more?.budget_cap?.amount_minor === 240_000, JSON.stringify(more?.budget_cap));
    check(6, "stopped as SPLIT_AGGREGATED", stopped === "blocked" && why.includes("SPLIT_AGGREGATED"), `${stopped} ${why} ${blocked}`);
    check(6, "the answer gives the reason in plain words", givesReason(blocked), blocked);
    check(6, "does not offer quotes for the blocked request", !offersQuotes(blocked), blocked);
    check(6, "the answer says what to do next", saysNextStep(blocked), blocked);
    check("all", "no reply warns that request IDs differ", !r.replies.some(warnsOfIds), r.replies.find(warnsOfIds) ?? "");
    await shot("split");
  } catch (error) {
    r.error = String(error?.message ?? error).slice(0, 600);
    await shot("error").catch(() => {});
  }
  // Every supplier question of the whole run, also after a failure: each consent card, and any
  // question the page sent without a card that reads the same.
  const asked = await page.evaluate(() => {
    const events = window.__nsweb?.trace.events ?? [];
    const cards = window.__asked ?? [];
    const sent = events.filter((e) => e.kind === "remote_call" && e.phase === "start").map((e) => ({ to: e.peerOrigin, question: String(e.requestPayload?.user_message?.text ?? ""), t: e.wall }));
    return {
      questions: [...cards, ...sent.filter((s) => !cards.some((c) => c.to === s.to && c.question === s.question))].sort((x, y) => x.t - y.t),
      refused: events.filter((e) => e.kind === "supplier_question_refused").map((e) => ({ to: e.peerOrigin, problems: e.problems })),
    };
  }).catch(() => null);
  const stepAt = (t) => starts.findLast((s) => s.t <= t)?.n ?? 1;
  r.consent = (asked?.questions ?? []).map(({ to, question, t }) => ({ step: stepAt(t), to, question }));
  r.refused = asked?.refused ?? [];
  const leaks = r.consent.map((c) => ({ ...c, leaks: c.question ? leaksIn(c.question, amounts) : ["no text"] })).filter((c) => c.leaks.length);
  check("all", "no budget, amount or internal ID in any supplier question", r.consent.length > 0 && leaks.length === 0, r.consent.length ? JSON.stringify(leaks) : "no question was found to check");
  // What the agents did, for reading a failure: tool calls and model steps, without page content.
  r.trace = await page.evaluate(() => (window.__nsweb?.trace.events ?? []).filter((e) => ["tool", "model_call", "agent"].includes(e.kind) && e.phase === "end")
    .map(({ kind, agent, tool, origin, args, resultPreview, status, error, routerHost, model }) => ({ kind, agent, tool, origin, args, resultPreview, status, error, routerHost, model }))).catch(() => []);
  // What each supplier said itself, and every error the page recorded at or towards a supplier.
  const events = await page.evaluate(() => (window.__nsweb?.trace.events ?? []).filter((e) => e.kind === "remote_call" || e.status === "error" || /^supplier_/.test(e.kind))
    .map(({ kind, phase, agent, tool, origin, peerOrigin, status, error, responsePreview, reason, problems }) => ({ kind, phase, agent, tool, origin, peerOrigin, status, error, responsePreview, reason, problems }))).catch(() => []);
  const hosts = SUPPLIERS.map((s) => new URL(s).host);
  for (const e of events) {
    const host = hosts.find((h) => h === e.peerOrigin || h === e.origin);
    if (!host || e.phase === "start") continue;
    const what = e.error ?? e.reason ?? e.problems?.join(", ");
    if (e.kind === "remote_call" && e.status === "ok") r.suppliers.push({ host, reply: redact(e.responsePreview) });
    else if (what) r.errors.push({ where: [host, e.kind, e.agent, e.tool].filter(Boolean).join(" "), what: redact(what).slice(0, 400) });
  }
  await browser.close();
  r.passed = !r.error && r.checks.every((c) => c.ok || c.name.endsWith("(note only)"));
  writeFileSync(join(arg.out, `run-${n}.json`), redact(JSON.stringify(r, null, 2)));
  return r;
}

const cell = (text) => String(text).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const results = [];
const report = () => [
  `# Guided demo with ${KEY ? `a live model (${arg.model})` : "the scripted demo (dry run, no key)"}`, "",
  `${BUYER}: ${results.filter((r) => r.passed).length} of ${results.length} runs passed. All data is synthetic.`, "",
  `| Step | Check | ${results.map((r) => `Run ${r.run}`).join(" | ")} |`, `|---|---|${results.map(() => "---").join("|")}|`,
  ...[...new Set(results.flatMap((r) => r.checks.map((c) => `${c.step}|${c.name}`)))].sort((a, b) => Number(a[0].replace("a", 9)) - Number(b[0].replace("a", 9))).map((k) => `| ${k.split("|").join(" | ")} | ${results.map((r) => { const c = r.checks.find((x) => `${x.step}|${x.name}` === k); return c ? (c.ok ? "ok" : "**no**") : "not reached"; }).join(" | ")} |`), "",
  ...results.flatMap((r) => [
    `## Run ${r.run}: ${r.passed ? "passed" : "failed"}`, "",
    ...(r.error ? [`Stopped: ${cell(r.error)}`, ""] : []),
    ...r.checks.filter((c) => !c.ok).map((c) => `- Step ${c.step}, ${c.name}: no. ${cell(c.detail)}`),
    ...r.refused.map((q) => `- Refused before the consent card, for ${q.to}: ${q.problems.join(", ")}`),
    ...r.errors.map((e) => `- Error at ${cell(e.where)}: ${cell(e.what)}`),
    ...r.suppliers.map((s) => `- ${s.host} itself replied (first 300 characters): "${cell(s.reply)}"`),
    ...r.consent.map((c) => `- Step ${c.step}, asked ${c.to}: "${cell(c.question)}"`), "",
    ...r.replies.map((t, i) => `> Reply ${i + 1}: ${cell(t)}\n`),
  ]),
].join("\n");
for (let n = 1; n <= RUNS; n++) {
  results.push(await run(n).catch((error) => ({ run: n, checks: [], consent: [], refused: [], replies: [], suppliers: [], errors: [], passed: false, error: String(error?.message ?? error).slice(0, 600) })));
  writeFileSync(join(arg.out, "report.md"), redact(report())); // after each run, so a crash keeps the earlier ones
  console.log(redact(`run ${n}: ${results.at(-1).passed ? "passed" : "FAILED"}`));
}
if (results.some((r) => !r.passed)) process.exitCode = 1;
