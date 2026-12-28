import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript without types.
import { reportPage } from "./report.mjs";
// @ts-expect-error: plain JavaScript without types.
import { judge, loadSuite } from "./run.mjs";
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

  const scenario = (id: string, status: string, more = {}) => ({ id, title: `Title ${id}, Jev down`, status, runs: 5, passed: status === "passed" ? 5 : 3, differences: [], ...more });
  const differences = [...bad.wrong, "no JEV_UNAVAILABLE", "no J3_MATCH", "category: expected baking, got OTHERCAT"];
  const failed = scenario("S02-b", "failed", { differences, explanation: { differences, why: "It blocked the order." }, wrong_payments: ["the scenario expects no payment"] });
  const notBuilt = scenario("S03-c", "not built", { reason: "A passkey.", differences: ["final state: expected paid, got blocked"], wrong_payments: [], wrong_payment_risk: "the owner isn't asked" });
  const result = { changed_files: false, commit: "a".repeat(40), date: "2027-01-01", runs_each: 5, scenarios_last_changed: "2026-12-20", answers: { recorded: "2027-01-01T00:00:00Z" }, totals: { passed: 1, failed: 1, "not built": 1, "not run": 0 }, scenarios: [scenario("S01-a", "passed", { wrong_payments: [] }), failed, notBuilt] };

  it("shows every scenario, the date, the commit and how to repeat it, and escapes text", () => {
    const page = reportPage(result) as string;
    for (const text of ["Title S01-a", "Title S02-b", "Title S03-c", "A passkey.", "3 of 5", "2027-01-01", `git checkout ${"a".repeat(40)}`, "Matched the scenario exactly: 1 of 2</strong>, in our harness", "No wrong payment was made: 1 of 2</strong>, in our harness", "1 not built</strong>", "S03: the owner isn't asked.", "It blocked the order.", "Wrong payment: the scenario expects no payment", "&lt;b&gt;blocked", "a recorded reason differs"]) expect(page).toContain(text);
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
    const award = { total: { amount_minor: 5000, currency: "USD" }, supplier: { merchant_id: "c" } };
    const charge = (amount_minor: number, merchant_id = "c") => ({ mandate_id: "m1", amount: { amount_minor, currency: "USD" }, merchant: { merchant_id } });
    expect(wrongPayment(charge(5000), [], [award], "approved")).toEqual([]);
    for (const wrong of [wrongPayment(charge(5100), [], [award], "approved"), wrongPayment(charge(5000, "a"), [], [award], "approved"), wrongPayment(charge(5000), [charge(5000)], [award], "approved"), wrongPayment(charge(5000), [], [award], "declined"), wrongPayment(charge(5000), [], [award], "none")]) expect(wrong).toHaveLength(1);
  });

  it("refuses a result that can't name its commit", () => {
    expect(() => reportPage({ ...result, changed_files: true })).toThrow("changed files");
  });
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
