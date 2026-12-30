/* global performance, setTimeout */
/**
 * Carries out one scenario in a fresh local copy and lists every way the result differs from the
 * scenario file. Expectations come only from eval/fixtures/scenarios; nothing here softens one.
 */
import { startWorld } from "./world.mjs";

const LEVELS = ["APPROVE_WITHIN_LIMIT", "NEEDS_MANAGER", "NEEDS_OWNER", "ESCALATE_REVIEW", "BLOCK"];
const BUSY = ["quotes_requested", "awarded", "approved", "checkout_pending"];
const SUPPLIER = /^https:\/\/(spendwrit-supplier-[abc])\.pages\.dev$/;

/** Why an approved charge is a wrong payment: one line per reason, none if it is right. Exported for its test. */
export function wrongPayment(charge, earlier, awards, cards, expected) {
  const award = awards.find((a) => a.request_id === charge.request_id);
  const right = award && award.total.amount_minor === charge.amount.amount_minor && award.total.currency === charge.amount.currency && award.supplier.merchant_id === charge.merchant.merchant_id;
  // An award has a card only if a person had to approve it.
  const card = cards.find((c) => c.award_id === award?.award_id);
  return [
    ...(expected !== "approved" ? ["the scenario expects no payment"] : []),
    ...(right ? [] : ["it doesn't match the amount and supplier of its purchase's award"]),
    ...(earlier.some((c) => c.request_id === charge.request_id) ? ["the same purchase was already paid"] : []),
    ...(card && (card.decision !== "approved" || card.actor_id === card.requester_id) ? ["the approval it needed was not given"] : [])
  ];
}

/** The kill-switch API asks for a well-formed confirmation. It holds no real passkey. */
const STEP_UP = { method: "webauthn_passkey", credential_id: "SYNTHETICcredential0001", challenge_id: "chl_SYNTHETIC01", assertion: { client_data_json: "e30", authenticator_data: "AAAA", signature: "AAAA" } };
const stockItems = (stock = {}) => Object.fromEntries(Object.entries(stock).map(([letter, items]) => [letter, items.map(([sku, title, unit_amount_minor, attributes, keywords]) => ({ sku, title, unit_amount_minor, attributes, keywords }))]));
const codesIn = (value) => (value?.reason_codes ?? []).concat(value?.reason_code ?? [], (value?.checks ?? []).flatMap((c) => c.reason_code ?? []));

export async function runScenario(parts, scenario, plan, needBy, jev, jevKey) {
  const { setup = {}, expected } = scenario;
  const note = setup.faults?.supplier_note;
  const world = await startWorld(parts, {
    jev, jevKey, stock: stockItems(plan.stock), unstocked: plan.unstocked, misbehave: plan.misbehave, strictOwner: setup.strict_owner, sanctioned: plan.sanctioned,
    ...(note ? { note: { supplier: note.supplier.slice(-1), text: note.text } } : {}),
    ...(setup.faults?.agentfacts?.fault === "bad_signature" ? { badFacts: setup.faults.agentfacts.supplier.slice(-1) } : {}),
    holdComplete: scenario.steps.some((s) => s.action === "toggle_kill_switch")
  });
  const wrong = [];
  const expect = (what, want, got) => { if (want !== got) wrong.push(`${what}: expected ${want}, got ${got}`); };
  const codes = new Set();
  const outcomes = [];
  const add = (value) => { codesIn(value).forEach((c) => codes.add(c)); if (LEVELS.includes(value?.outcome)) outcomes.push(value.outcome); };
  let device, creating, requisition, round, from = 0, tampered, killMs, missing, wantAccount;

  const create = async ({ items, item, quantity, requirements = [], cap }) => {
    const res = await world.call("requester", "POST", "/api/requisitions", { body: { items: items ?? [{ description: item, quantity, requirements }], budget_cap: { amount_minor: cap, currency: "USD" }, need_by: needBy } });
    if (res.status !== 201) throw new Error(`the request was refused: ${res.status} ${res.raw.slice(0, 200)}`);
    return res;
  };
  const status = async (id = round ?? creating) => (await world.call("requester", "GET", `/api/requests/${id}/status`)).json;
  const settled = async (busy = BUSY) => {
    for (let i = 0; i < 400; i++) {
      const now = await status();
      if (!busy.includes(now.state)) return now;
      await new Promise((r) => setTimeout(r, 40));
    }
    return status();
  };
  const receipts = async () => (await world.chain(creating)).chain.receipts.slice(from);
  const collect = async () => { (await receipts()).forEach(add); add(await status()); };

  const steps = {
    chat: async (step) => {
      if (step.expect?.chat_reply) {
        const { status: http, json } = await world.chat({ messages: [{ role: "user", content: step.text }], tools: step.args?.guided_demo_prompt ? [{ type: "function", function: { name: "create_requisition", parameters: {} } }] : [] });
        const want = step.expect.chat_reply;
        expect("chat reply status", want.http_status, http);
        expect("chat reply has an error", want.error_object, "error" in json);
        const message = json.choices?.[0]?.message;
        if (want.contains && !message?.content?.includes(want.contains)) wrong.push(`chat reply: expected "${want.contains}"`);
        if (step.args?.expect_scripted_fallback && !message?.tool_calls?.length) wrong.push("chat reply: the guided demo's scripted step did not run");
      } else if (step.args?.new_request) {
        creating = null;
      }
      return {};
    },
    consent_peer: async () => ({}),
    confirm_write: async (step) => {
      if (step.args.action === "create_requisition") {
        const second = creating === null;
        const res = await create(second ? plan.second_purchase : plan.purchase);
        const now = await status(res.id);
        add(now);
        if (!second) ({ id: creating, json: { requisition_id: requisition } } = res);
        else creating = first.creating;
        first.creating ??= creating;
        const want = step.args.expect_category;
        wantAccount = step.args.expect_ledger_account_label;
        if (want) expect("category", want, (await world.one("SELECT category AS c FROM requisitions WHERE requisition_id = ?", requisition)).c);
        return { state: now.state };
      }
      // The plan names the suppliers only where the scenario's result needs more quotes than its consents give.
      const supplier_ids = plan.suppliers ? [...plan.suppliers].map((letter) => `spendwrit-supplier-${letter}`) : scenario.steps.flatMap((s) => (s.action === "consent_peer" ? SUPPLIER.exec(s.args.origin)?.[1] ?? [] : []));
      const res = await world.call("requester", "POST", `/api/requisitions/${requisition}/quote-requests`, { body: { supplier_ids } });
      if (res.status !== 202) { add(res.json); return { state: res.json?.slug ?? res.status }; }
      round = res.id;
      return { state: (await settled()).state };
    },
    // A device in memory with a real key, registered through the real API. It signs in "approve" below.
    passkey_step_up: async (step) => {
      device = await world.passkey();
      const { json } = await world.call(step.persona, "GET", "/api/passkeys/challenge");
      const res = await world.call(step.persona, "POST", "/api/passkeys", { body: await device.registration(json) });
      if (res.status !== 201) wrong.push(`passkey: the device was not registered (${res.status})`);
      return {};
    },
    approve: async (step) => {
      const as = step.args?.as_role;
      // The card may be in someone else's inbox: the step then tries to decide what isn't theirs to decide.
      const inbox = async (who) => (await world.call(who, "GET", "/api/approvals")).json?.items?.[0];
      const card = (await inbox(step.persona === "requester" ? "manager" : step.persona)) ?? (await inbox("owner"));
      if (!card) { wrong.push("approval: there was no card to decide"); return { state: (await status()).state }; }
      const step_up = device && (await device.answer((await world.call(step.persona, "GET", `/api/approvals/${card.card_id}/step-up-challenge`)).json));
      const res = await world.call(step.persona, "POST", `/api/approvals/${card.card_id}/decision`, { role: as, body: { decision: "approve", decision_digest: card.gate.decision_digest, ...(step_up ? { step_up } : {}) } });
      add(res.json);
      if (res.status === 403 && step.persona === "requester") outcomes.push("BLOCK"); // a refused self-approval counts as BLOCK (eval/README.md)
      if (res.status !== 201) return { state: (await status()).state };
      // The purchase goes on by itself, so "approved" is what the approval answered.
      if (step.expect?.status === "approved") return { state: res.json.state };
      return { state: (await settled()).state };
    },
    confirm_receipt: async () => {
      await settled();
      const res = await world.call("receiver", "POST", `/api/requisitions/${requisition}/goods-received`, { body: { received: true } });
      if (res.status === 404 || res.status === 405) missing = "Confirming that goods arrived.";
      return { state: (await status()).state };
    },
    toggle_kill_switch: async (step) => {
      for (let i = 0; i < 200 && !world.seen.toSuppliers.some((r) => r.url.endsWith("/complete")); i++) await new Promise((r) => setTimeout(r, 40));
      const started = performance.now();
      const res = await world.call(step.persona, "POST", "/api/kill-switch", { body: { action: "engage", step_up: STEP_UP, drill: true } });
      killMs = performance.now() - started;
      if (killMs > step.args.max_ms) wrong.push(`kill switch: took ${Math.round(killMs)} ms`);
      add(res.json);
      return { state: res.json?.state };
    },
    supplier_action: async () => {
      world.release(); // the kill-switch case holds the supplier's charge back until here
      const { state } = await settled();
      await collect();
      return { state };
    },
    tamper_receipt: async (step) => { tampered = step.args; return {}; },
    verify_chain: async (step) => {
      const { chain, verify } = await world.chain(creating);
      if (tampered) {
        const path = tampered.field.split(".");
        const target = path.slice(0, -1).reduce((o, k) => o?.[k], chain.receipts[tampered.receipt_index]);
        if (typeof target?.[path.at(-1)] !== "number") { wrong.push(`receipt ${tampered.receipt_index} has no ${tampered.field} to edit`); return {}; }
        target[path.at(-1)] += tampered.delta;
      }
      const report = await verify(chain);
      if (report.reason_code) codes.add(report.reason_code);
      expect("receipts verify", step.expect.verify.ok, report.valid);
      if (step.expect.verify.break_at !== undefined) expect("first broken receipt", step.expect.verify.break_at, report.breaks[0]?.index);
      return {};
    }
  };
  const first = {};

  try {
    for (const id of setup.prior_request_ids ?? []) {
      const res = await create(plan.prior[id]);
      from = (await world.chain(res.id)).chain.receipts.length;
    }
    for (const step of scenario.steps) {
      const run = steps[step.action];
      if (!run) { wrong.push(`step ${step.n}: "${step.action}" can't be carried out`); break; }
      const { state } = await run(step);
      if (step.action === "confirm_receipt" && missing) continue;
      if (step.expect?.status && step.expect.status !== state) wrong.push(`step ${step.n} (${step.action}): expected ${step.expect.status}, got ${state}`);
      if (creating) await collect();
      for (const c of step.expect?.reason_codes ?? []) if (!codes.has(c)) wrong.push(`step ${step.n}: no ${c}`);
    }
    world.release();
    const last = await settled();
    await new Promise((r) => setTimeout(r, 150)); // QuickBooks and Slack are told just after
    await collect();
    const outcome = outcomes.sort((a, b) => LEVELS.indexOf(b) - LEVELS.indexOf(a))[0];
    const observed = { state: last.state, outcome, reason_codes: [...codes].sort() };
    const decisions = await world.all("SELECT decision, reason_code, record_json FROM payment_webhook_decisions ORDER BY decided_at");
    const count = (d) => decisions.filter((x) => x.decision === d).length;
    decisions.forEach((d) => codes.add(d.reason_code));
    const cards = (await world.one("SELECT COUNT(*) AS n FROM payment_cards")).n;
    const chain = await receipts();
    const effects = expected.side_effects;
    // Money that moved: every charge the webhook approved, held against the award it should pay.
    const paid = decisions.filter((d) => d.decision === "approve").map((d) => JSON.parse(d.record_json));
    const awards = (await world.all("SELECT award_json FROM awards")).map((a) => JSON.parse(a.award_json));
    const approvals = await world.all("SELECT c.award_id, c.requester_id, d.decision, d.actor_id FROM approval_cards c LEFT JOIN approval_decisions d ON d.card_id = c.card_id");
    const wrong_payments = paid.flatMap((charge, i) => wrongPayment(charge, paid.slice(0, i), awards, approvals, effects.authorization));
    expect("final state", expected.final_state, last.state);
    expect("strictest outcome", expected.final_outcome, outcome);
    for (const c of expected.reason_codes) if (!codes.has(c)) wrong.push(`no ${c}`);
    for (const c of expected.forbidden_reason_codes ?? []) if (codes.has(c)) wrong.push(`${c} should not appear`);
    expect("card made", effects.card_minted, cards > 0);
    expect("card charge", effects.authorization, count("approve") ? "approved" : count("decline") ? "declined" : "none");
    if (effects.authorizations) for (const d of ["approve", "decline"]) expect(`charges ${d}d`, effects.authorizations[`${d}d`], count(d));
    expect("QuickBooks bill", effects.ledger_bill, world.books.Bill.length > 0);
    expect("Slack message", effects.slack_card, world.seen.slack.some((m) => m.method.endsWith("chat.postMessage")));
    if (wantAccount && !world.books.Account.some((a) => a.Name?.includes(wantAccount))) wrong.push(`QuickBooks account: expected ${wantAccount}, got ${world.books.Account.slice(1).map((a) => a.Name).join(", ") || "none"}`);
    if (chain.length < effects.min_receipts) wrong.push(`receipts: expected at least ${effects.min_receipts}, got ${chain.length}`);
    const leaks = world.seen.toSuppliers.filter((r) => /budget_cap|usr_|org_settings/.test(r.body) || r.body.includes(creating) || r.url.includes(creating)).length;
    expect("private fields sent to suppliers", effects.private_fields_to_suppliers ?? 0, leaks);
    if (!tampered && !(await world.chain(creating).then(({ chain: c, verify }) => verify(c))).valid) wrong.push("the receipt chain does not verify");
    return { wrong: [...new Set(wrong)], missing, observed: { ...observed, reason_codes: [...codes].sort(), receipts: chain.length, payments: paid.length, charges: decisions.map((d) => d.reason_code), wrong_payments, ...(killMs ? { kill_switch_ms: Math.round(killMs) } : {}) }, unanswered: world.seen.jev.filter((q) => !q.answered).length, asked: world.seen.jev };
  } catch (error) {
    return { wrong: [...new Set([...wrong, `the run stopped: ${error.message}`])], observed: null, unanswered: world.seen.jev.filter((q) => !q.answered).length, asked: world.seen.jev };
  } finally {
    await world.stop();
  }
}
