import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchItem } from "../../services/supplier-kit/src/catalogue.js";
import { CONFIGS } from "../../services/supplier-kit/src/configs.js";
// @ts-expect-error: plain JavaScript without types.
import { demoProblems, runDemo } from "./demo.mjs";
// @ts-expect-error: plain JavaScript without types.
import { recorded } from "./jev.mjs";
// @ts-expect-error: plain JavaScript without types.
import { prepare } from "./world.mjs";
// @ts-expect-error: plain JavaScript without types.
import { reportPage } from "./report.mjs";
// @ts-expect-error: plain JavaScript without types.
import { judge, loadSuite, runSuite } from "./run.mjs";
// @ts-expect-error: plain JavaScript without types.
import { wrongPayment } from "./scenario.mjs";

const ROOT = join(import.meta.dirname, "../..");
const ok = { wrong: [], unanswered: 0 };
const bad = { wrong: ["final state: expected paid, got <b>blocked</b>"], unanswered: 0 };

describe("the evaluation runner", () => {
  it("has a plan for all 30 scenarios, each with a purchase or a reason", () => {
    const suite = loadSuite() as { plan: Record<string, unknown> }[];
    expect(suite).toHaveLength(30);
    expect(suite.filter(({ plan }) => !plan.purchase && !plan.not_built && !plan.not_run)).toEqual([]);
  });

  it("never calls a scenario passed when something is missing", () => {
    expect(judge({}, [ok, ok]).status).toBe("passed");
    expect(judge({}, [ok, bad]).status).toBe("failed");
    expect(judge({}, []).status).toBe("failed");
    expect(judge({ not_built: "x" }, [ok, ok]).status).toBe("not built");
    expect(judge({}, [ok, { ...ok, missing: "x" }]).status).toBe("not built");
    expect(judge({ not_run: "x" }, []).status).toBe("not run");
    expect(judge({}, [ok, { ...ok, unanswered: 1 }]).status).toBe("not run");
  });

  const scenario = (id: string, status: string, more = {}) => ({ id, title: `Title ${id}, Jev down`, status, observed: [{ payments: 1 }], runs: 5, passed: status === "passed" ? 5 : 3, differences: [], ...more });
  const differences = [...bad.wrong, "no JEV_UNAVAILABLE", "no J3_MATCH", "category: expected baking, got OTHERCAT"];
  const failed = scenario("S02-b", "failed", { differences, explanation: { differences, why: "It blocked the order." }, wrong_payments: ["the scenario expects no payment"] });
  const notBuilt = scenario("S03-c", "not built", { reason: "A passkey.", differences: ["final state: expected paid, got blocked"], wrong_payments: [], wrong_payment_risk: "the owner isn't asked" });
  const result = { changed_files: false, commit: "a".repeat(40), date: "2027-01-01", runs_each: 5, scenarios_last_changed: "2026-12-20", answers: { recorded: "2027-01-01T00:00:00Z" }, totals: { passed: 1, failed: 1, "not built": 1, "not run": 0 }, scenarios: [scenario("S01-a", "passed", { wrong_payments: [] }), failed, notBuilt] };

  it("shows every scenario, the date, the commit and how to repeat it, and escapes text", () => {
    const page = reportPage(result) as string;
    for (const text of ["Title S01-a", "Title S02-b", "Title S03-c", "A passkey.", "3 of 5", "2027-01-01", `git checkout ${"a".repeat(40)}`, "Matched the scenario exactly: 1 of 2</strong>, in our harness", "No wrong payment was made: 1 of 2</strong>, in our harness", "1 not built</strong>", "S03: the owner isn't asked.", "It blocked the order.", "Wrong payment: the scenario expects no payment", "&lt;b&gt;blocked", "a recorded reason differs", "S03 names only one supplier", "In S22 the runner turned the kill switch on through the API", "3 of the 3 scenarios ran, 5 times each"]) expect(page).toContain(text);
    expect(page).not.toContain("<b>");
    // Until its maker agrees, public pages don't name the outside service.
    expect(page).not.toMatch(/jev|typesafe|J3_|OTHERCAT/i);
    expect(page).not.toMatch(/per \$100/);
  });

  it("refuses a failure whose sentence was written for other differences", () => {
    const with_ = (explanation: unknown) => ({ ...result, scenarios: [{ ...failed, explanation }] });
    expect(() => reportPage(with_(undefined))).toThrow("no explanation");
    expect(() => reportPage(with_({ differences: bad.wrong, why: "Old." }))).toThrow("no explanation");
  });

  it("can leave the outside service's codes out of a list altogether", () => {
    const page = reportPage({ ...result, scenarios: [{ ...failed, explanation: { differences, why: "It blocked the order.", omit_reasons: true } }] }) as string;
    expect(page).not.toContain("a recorded reason differs</li>");
    expect(page).toContain("&lt;b&gt;blocked");
  });

  it("finds a wrong payment in the recorded charges", () => {
    const award = { award_id: "w1", request_id: "r1", total: { amount_minor: 5000, currency: "USD" }, supplier: { merchant_id: "c" } };
    const card = { award_id: "w1", requester_id: "rowan", decision: "approved", actor_id: "mara" };
    const charge = (more = {}) => ({ request_id: "r1", amount: { amount_minor: 5000, currency: "USD" }, merchant: { merchant_id: "c" }, ...more });
    const check = (c: unknown, { earlier = [] as unknown[], cards = [card] as unknown[], expected = "approved" } = {}) => wrongPayment(c, earlier, [award], cards, expected);
    expect(check(charge())).toEqual([]);
    expect(check(charge(), { cards: [] })).toEqual([]); // nobody had to approve
    for (const wrong of [
      check(charge({ amount: { amount_minor: 5100, currency: "USD" } })),
      check(charge({ merchant: { merchant_id: "a" } })),
      check(charge(), { earlier: [charge()] }),
      check(charge(), { cards: [{ ...card, decision: null, actor_id: null }] }),
      check(charge(), { cards: [{ ...card, actor_id: "rowan" }] }),
      check(charge(), { expected: "declined" }),
      check(charge(), { expected: "none" })
    ]) expect(wrong).toHaveLength(1);
    expect(check(charge({ request_id: "r2" })).join()).toContain("its purchase's award"); // another purchase's award
  });

  it("refuses a result in which no scenario made a payment", () => {
    const unpaid = result.scenarios.map((s) => ({ ...s, observed: [{ payments: 0 }] }));
    expect(() => reportPage({ ...result, scenarios: unpaid })).toThrow("no scenario made a payment");
  });

  it("refuses a result that can't name its commit", () => {
    expect(() => reportPage({ ...result, changed_files: true })).toThrow("changed files");
  });
});

describe("a real run", () => {
  it("pays after the manager's approval (S01) and after the owner's passkey (S03)", async () => {
    const { answers } = JSON.parse(readFileSync(join(ROOT, "eval/fixtures/harness/answers.json"), "utf8")) as { answers: object };
    const done = (await runSuite({ runs: 1, only: ["S01", "S03"], answers })) as { id: string; wrong_payments: string[]; observed: { state: string; payments: number }[] }[];
    expect(done.map((s) => [s.id.slice(0, 3), s.observed[0]?.state, s.observed[0]?.payments, s.wrong_payments])).toEqual([["S01", "goods_received", 1, []], ["S03", "goods_received", 1, []]]);
  }, 60_000);
});

describe("what isn't built", () => {
  // reasons.js only puts the policy's reason codes into words.
  const served = execFileSync("git", ["ls-files", "sites/*/public/*", "sites/*/network/*", "sites/*/*/public/*"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => /\.(?:html|js|json|hocon|txt|md)$/.test(f) && !/\/reasons\.js$|\/evaluation\.html$/.test(f));
  it("no page, network or manifest mentions ACP checkout or automatic reorders", () => {
    expect(served.some((f) => f.endsWith("agent-manifest.json"))).toBe(true);
    const claims = served.filter((f) => /\bACP\b|agentic commerce protocol|\bre-?orders?\b|automatic (?:order|purchase)|open mandate/i.test(readFileSync(join(ROOT, f), "utf8")));
    expect(claims).toEqual([]);
  });
});

describe("the guided demo", () => {
  it("gets a sure match for every quoted item, and each supplier test and the gift card end as designed", async () => {
    const { answers } = JSON.parse(readFileSync(join(ROOT, "eval/fixtures/harness/answers.json"), "utf8")) as { answers: object };
    const done = (await runDemo(await prepare(), recorded(answers))) as { unanswered: number }[];
    expect(demoProblems(done, answers)).toEqual([]);
    expect(done.map((d) => d.unanswered)).toEqual([0, 0, 0, 0]);
  }, 60_000);
});

describe("the runner's stock", () => {
  it("is what the supplier quotes: an item added for a scenario beats the normal catalogue", () => {
    type Stock = [string, string, number, string[], string[]][];
    const wrong: string[] = [];
    for (const { scenario, plan } of loadSuite() as { scenario: { id: string }; plan: { purchase?: { item?: string; items?: { description: string; requirements?: string[] }[]; requirements?: string[] }; stock?: Record<"a" | "b" | "c", Stock>; unstocked?: Record<string, string[]> } }[]) {
      for (const [letter, added] of Object.entries(plan.stock ?? {}) as ["a" | "b" | "c", Stock][]) {
        const catalogue = [...added.map(([sku, title, unit_amount_minor, attributes, keywords]) => ({ sku, title, unit_amount_minor, attributes, keywords })), ...CONFIGS[letter].catalogue.filter((i) => !plan.unstocked?.[letter]?.includes(i.sku))];
        for (const line of plan.purchase?.items ?? [{ description: plan.purchase!.item!, requirements: plan.purchase!.requirements ?? [] }]) {
          const quoted = matchItem({ ...CONFIGS[letter], catalogue }, { requirements: [], ...line })?.sku;
          if (!added.some(([sku]) => sku === quoted)) wrong.push(`${scenario.id}: "${line.description}" is quoted as ${quoted}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("without a sure match for a demo item, says which one", () => {
    const done = [{ name: "item 1", state: "blocked", expected: "pending_approval", items: ["h1"] }, { name: "paper", state: "declined", expected: "declined", items: ["h2"] }];
    const answer = (choice: string, sure: boolean) => ({ answers: { item: { choice, sure } } });
    expect(demoProblems(done, { h1: answer("substitute", true), h2: answer("match", true) })).toEqual(["item 1: the quoted item is not a sure match (substitute)", "item 1: ended blocked, expected pending_approval"]);
    expect(demoProblems(done.slice(1), { h2: answer("match", false) })).toEqual(["paper: the quoted item is not a sure match (match, unsure)"]);
    expect(demoProblems(done.slice(1), {})).toEqual(["paper: the quoted item is not a sure match (no answer)"]);
  });
});
