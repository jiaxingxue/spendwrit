// The buyer pages in plain words: reason codes, quotes and the activity list (public/reasons.js,
// quotes.js, activity-log.js). The pages themselves: tests/e2e/purchase.spec.ts. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain browser module without types
import { activityRow, redactor, siteLabel, toolLabel } from "../public/activity-log.js";
// @ts-expect-error plain browser module without types
import { when } from "../public/dom.js";
// @ts-expect-error plain browser module without types
import { day, itemsText, quoteResult, readPurchase, sanctionsNote } from "../public/quotes.js";
// @ts-expect-error plain browser module without types
import { decisionOf, explain, outcomeText, PASSED, personText, WHY } from "../public/reasons.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const contracts = resolve(import.meta.dirname, "../../../packages/contracts");
const json = (file: string) => JSON.parse(readFileSync(resolve(contracts, file), "utf8"));
const summary = json("fixtures/valid/purchase-summary/pending-approval.json");
const trace: Any = await (async () => {
  const { TraceBus } = await import(new URL("../runtime/vendor/trace.js", import.meta.url).href);
  return new TraceBus();
})();

describe("reason codes in words", () => {
  const codes: { code: string; outcome: string | null }[] = json("catalogue/reason-codes.json").codes;

  it("every code of the contract has words, once, and no word is a code", () => {
    expect([...Object.keys(WHY), ...Object.keys(PASSED)].sort()).toEqual(codes.map((c) => c.code).sort());
    for (const text of [...Object.values(WHY), ...Object.values(PASSED)] as string[]) {
      expect(text).toMatch(/^[A-Z].*\.$/);
      expect(text).not.toMatch(/[A-Z]+_[A-Z]+|Jev|TypeSafe|DoA|OFAC/);
    }
  });

  it("a code that needs someone or stops a purchase is never listed as a passed check", () => {
    for (const { code, outcome } of codes) if (outcome && outcome !== "APPROVE_WITHIN_LIMIT") expect(Object.hasOwn(PASSED, code), code).toBe(false);
  });

  it("a check that was unsure or gave no answer is never listed as passed", () => {
    const fine = ["J1_CATEGORY_ASSIGNED", "J2_NO_SPLIT_INTENT", "J3_MATCH", "J5_CLEAN"];
    expect(explain(fine).passed).toHaveLength(4);
    // One supplier's note was fine and another's was not: each is said about its own.
    expect(explain(["J5_CLEAN", "J5_INJECTION_QUARANTINED"])).toMatchObject({ why: [expect.stringMatching(/^At least one supplier's note/)], passed: [expect.stringMatching(/^The chosen supplier's note/)] });
    for (const doubt of ["JEV_LOW_CONFIDENCE", "JEV_UNAVAILABLE", "JEV_UNAVAILABLE_STRICT_OWNER"]) expect(explain([...fine, doubt]).passed).toEqual(["A spending category was assigned."]);
  });

  it("puts why first, says what to do next, and never drops a code it does not know", () => {
    const split = explain(["SPLIT_AGGREGATED", "VENDOR_VERIFIED"]);
    expect(split.why).toEqual([expect.stringMatching(/split purchase/)]);
    expect(split.passed).toEqual(["The supplier is verified."]);
    expect(split.next).toMatch(/one request/);
    expect(explain(["NEW_RULE", "constructor"]).why).toEqual(["Another rule applied. Its code is under Details."]);
    // Once a purchase is stopped, who would have approved it is no reason any more.
    expect(explain(["SPLIT_AGGREGATED", "DOA_NEEDS_MANAGER"]).why).toHaveLength(1);
    expect(explain(["DOA_NEEDS_MANAGER"]).why).toHaveLength(1);
    // A losing quote's fault must never read as one of the supplier being approved.
    expect(explain(["DOA_NEEDS_OWNER", "J3_SUBSTITUTE", "J3_MISMATCH"]).why.slice(1)).toEqual([expect.stringMatching(/^At least one supplier .* not used/), expect.stringMatching(/^At least one quote .* not used/)]);
    expect(explain(undefined)).toEqual({ why: [], passed: [], next: null });
    // A split in other words waits for the owner, who needs a passkey to approve it; once stopped, what stopped it comes first.
    expect(explain(["SPLIT_DISGUISED_J2"]).next).toMatch(/the owner decides, and approving it needs the owner's passkey/);
    expect(explain(["SPLIT_DISGUISED_J2", "QUOTES_INSUFFICIENT"]).next).toMatch(/start a new request/);
    // And nobody is still asked to approve it.
    expect(explain(["QUOTES_INSUFFICIENT", "J3_MISMATCH", "SPLIT_DISGUISED_J2", "JEV_UNAVAILABLE", "JEV_LOW_CONFIDENCE"]).why).toHaveLength(2);
    // How many quotes the amount needs is worth knowing while a purchase goes on, not once it is stopped.
    expect(explain(["DOA_NEEDS_MANAGER", "QUOTES_THREE_REQUIRED"]).passed).toHaveLength(1);
    expect(explain(["SPLIT_AGGREGATED", "QUOTES_THREE_REQUIRED", "VENDOR_VERIFIED"]).passed).toEqual(["The supplier is verified."]);
    // The two J3 codes may only be about a losing quote, so they don't tell that the purchase stopped.
    for (const { code, outcome } of codes) if (outcome === "BLOCK" && !code.startsWith("J3_")) expect(explain([code, "QUOTES_THREE_REQUIRED"]).passed, code).toEqual([]);
  });
});

describe("wording once the approval is decided", () => {
  it("asks for nothing any more, whatever the reason was", () => {
    // SOLO_COOLING_OFF is a standing rule, and this sandbox never lets such an approval through.
    for (const code of Object.keys(WHY).filter((c) => c !== "SOLO_COOLING_OFF")) for (const decided of ["approved", "denied", "expired"]) {
      const { why, next } = explain([code], "purchase", decided);
      expect(why.join(" "), code).not.toMatch(/\b(?:has to|needs the owner's passkey|needs the owner's approval|waits until)\b/);
      if (["PAYEE_CHANGE_HOLD", "SPLIT_DISGUISED_J2"].includes(code)) expect(next, code).toBeNull();
    }
  });

  it("a denied gift card says why the owner was asked, and no longer asks for a passkey", () => {
    const codes = ["CASH_LIKE_NEEDS_OWNER", "DOA_NEEDS_MANAGER", "STEP_UP_PASSKEY_REQUIRED"];
    expect(explain(codes).why).toHaveLength(3);
    expect(explain([...codes, "APPROVAL_DENIED"]).why).toEqual([WHY.CASH_LIKE_NEEDS_OWNER, WHY.APPROVAL_DENIED]);
    // On the approval card, whose codes don't say how it ended.
    expect(explain(codes, "purchase", "denied").why).toEqual([WHY.CASH_LIKE_NEEDS_OWNER, expect.stringMatching(/had to approve it/)]);
  });

  it("a paid order with changed payout details says that the owner confirmed them", () => {
    const q = { ...summary.quotes[0], payout_check: "changed" };
    expect(explain(["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED", "APPROVAL_GRANTED"])).toMatchObject({ why: [expect.stringMatching(/only the owner can confirm/), "This approval needed the owner's passkey."], next: null });
    expect(quoteResult(q, summary, "approved")).toBe("Chosen: the lowest usable quote. Its payout details changed, and the owner confirmed them.");
    for (const no of ["denied", "expired"]) expect(quoteResult(q, summary, no)).toMatch(/changed and were not confirmed\.$/);
    expect([decisionOf(["APPROVAL_GRANTED"]), decisionOf(["APPROVAL_DENIED"]), decisionOf(["APPROVAL_EXPIRED"]), decisionOf(["PAYEE_CHANGE_HOLD"]), decisionOf(undefined)]).toEqual(["approved", "denied", "expired", null, null]);
  });
});

describe("the sanctions check in words", () => {
  const note = (list: Any) => {
    vi.stubGlobal("document", { createElement: (tag: string) => { const node: Any = { tag, attrs: {}, children: [], setAttribute: (n: string, v: string) => (node.attrs[n] = v), append: (...c: Any[]) => node.children.push(...c) }; return node; } });
    const node = sanctionsNote(list && { sanctions_list: list });
    vi.unstubAllGlobals();
    return node && { text: node.children.map((c: Any) => (typeof c === "string" ? c : c.children.join(""))).join(""), links: node.children.filter((c: Any) => c.tag === "a").map((a: Any) => a.attrs.href) };
  };
  const list = { source: "OFAC_SDN", status: "current", list_date: "2027-01-11", checked_at: "2027-01-12T06:00:00Z", digest: "x" };

  it("says which list, how old it is, and where to look an entry up", () => {
    expect(note(undefined)).toBeNull();
    expect(note(list)).toEqual({ text: "Sanctions check: it uses the US Treasury's list of 11 January 2027, last checked with the Treasury on 12 January 2027.", links: [] });
    expect(note({ ...list, status: "too_old" }).text).toBe("Sanctions check: the US Treasury's list of 11 January 2027 was last checked with the Treasury on 12 January 2027. That is too long ago to clear a supplier, so the owner has to decide.");
    expect(note({ source: "OFAC_SDN", status: "missing" }).text).toBe("Sanctions check: the US Treasury's list has not been loaded yet, so no supplier can be cleared and the owner has to decide.");
    expect(note({ ...list, entries: [900001, "javascript:x"] })).toEqual({ text: expect.stringContaining("Look at entry 900001 on the Treasury's site."), links: ["https://sanctionssearch.ofac.treas.gov/Details.aspx?id=900001"] });
  });
});

describe("approval card words", () => {
  it("names people and the policy result, and never hides an ID it can't read", () => {
    expect(personText("usr_requester_rowan")).toBe("Rowan (requester)");
    for (const other of ["agt_flour_reorder", "usr_1", "someone"]) expect(personText(other)).toBe(other);
    expect(outcomeText("NEEDS_MANAGER")).toBe("Needs a manager's approval");
    expect(outcomeText("constructor")).toBe("Needs a decision");
  });

  it("writes times with the same date style as dates", () => {
    expect(when("2027-01-30T12:00:00Z")).toMatch(/^\d{1,2} January 2027, \d{1,2}:\d\d\s[AP]M$/);
  });
});

describe("quotes", () => {
  it("says why each quote won or lost", () => {
    const [a, c, b] = summary.quotes;
    expect(quoteResult(a, summary)).toBe("Chosen: the lowest usable quote.");
    expect(quoteResult(c, summary)).toBe("Not chosen: $619.20 more.");
    expect(quoteResult(b, summary)).toBe("No clear answer came back.");
    expect(quoteResult({ ...c, total: a.total }, summary)).toMatch(/same total/);
    expect(quoteResult({ ...c, status: "excluded", reason_codes: ["VENDOR_VERIFIED", "J3_SUBSTITUTE"] }, summary)).toBe("Not usable. The supplier offered a different item from the one requested.");
    const aside = { ...c, status: "excluded", reason_codes: ["J3_SUBSTITUTE", "J5_INJECTION_QUARANTINED"] };
    expect(quoteResult(aside, summary)).toBe("Not usable. The supplier offered a different item from the one requested. Its note looked like instructions to the software, so it was set aside.");
    expect(quoteResult({ ...a, reason_codes: aside.reason_codes.slice(1) }, summary)).toMatch(/^Chosen: the lowest usable quote\. Its note .* set aside\.$/);
    expect(quoteResult({ ...c, status: "refused" }, summary)).toMatch(/refused/);
  });

  it("says exactly why a supplier's identity was not accepted", () => {
    const c = summary.quotes[1];
    const excluded = (identity_check?: string, codes = ["VENDOR_AGENTFACTS_INVALID"]) => quoteResult({ ...c, status: "excluded", reason_codes: codes, ...(identity_check ? { identity_check } : {}) }, summary);
    expect(excluded("unreadable")).toBe("Not usable. The supplier's identity file could not be read, even on a second try.");
    expect(excluded("bad_signature")).toBe("Not usable. The supplier's identity file was not signed with the key held for this supplier.");
    expect(excluded("expired")).toBe("Not usable. The supplier's identity file had expired.");
    expect(excluded("wrong_details")).toBe("Not usable. The supplier's identity file has details or dates that aren't right.");
    expect(excluded()).toBe("Not usable. The supplier's identity record could not be verified.");
    expect(excluded("expired", ["VENDOR_AGENTFACTS_INVALID", "J3_SUBSTITUTE"])).toBe("Not usable. The supplier's identity file had expired. The supplier offered a different item from the one requested.");
    expect(excluded("valid", ["VENDOR_VERIFIED", "J3_SUBSTITUTE"])).toBe("Not usable. The supplier offered a different item from the one requested.");
  });

  it("says what the check of the payout details found", () => {
    const [a, c] = summary.quotes;
    expect(quoteResult({ ...a, payout_check: "changed" }, summary)).toBe("Chosen: the lowest usable quote. Its payout details changed, so the owner has to confirm them first.");
    expect(quoteResult({ ...a, payout_check: "same" }, summary)).toBe("Chosen: the lowest usable quote.");
    expect(quoteResult({ ...c, payout_check: "changed" }, summary)).toBe("Not chosen: $619.20 more.");
    const excluded = (payout_check?: string) => quoteResult({ ...c, status: "excluded", reason_codes: ["VENDOR_VERIFIED", "PAYOUT_DETAILS_UNVERIFIED"], ...(payout_check ? { payout_check } : {}) }, summary);
    expect(excluded("unreadable")).toBe("Not usable. The supplier's payout details could not be read, even on a second try.");
    expect(excluded("bad_signature")).toBe("Not usable. The supplier's payout details were not signed with the key held for this supplier.");
    expect(excluded("wrong_details")).toBe("Not usable. The supplier's payout details have contents or dates that aren't right.");
    expect(excluded()).toBe("Not usable. The supplier's payout details could not be read or checked, so nothing is bought from it.");
    expect(explain(["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED"])).toMatchObject({ next: expect.stringContaining("A manager can't release it") as unknown });
  });

  it("writes items and dates as people do", () => {
    expect(itemsText(summary.items)).toBe("20 × Ergonomic office chairs");
    expect(day("2027-01-30")).toBe("30 January 2027");
    expect(day("soon")).toBe("soon");
  });

  it("reads one purchase, and anything unclear is null", async () => {
    const api = (status: number, body: unknown) => vi.fn<(path: string) => Promise<Response>>(async () => Response.json(body, { status }));
    const good = api(200, summary);
    expect(await readPurchase(good, summary.request_id)).toEqual(summary);
    expect(good.mock.calls[0]![0]).toBe(`/api/requests/${summary.request_id}/purchase`);
    for (const bad of [api(404, {}), api(200, null), api(200, { ...summary, request_id: "other" }), vi.fn(async () => { throw new TypeError("network"); })]) expect(await readPurchase(bad, summary.request_id)).toBeNull();
  });
});

describe("activity list", () => {
  const place = { home: "buyer.test", siteOrigin: "https://buyer.test" };
  const row = (kind: string, start: object, end?: object) => {
    const id = trace.start(kind, { origin: "buyer.test", ...start });
    if (end) trace.end(id, end);
    return { id, row: activityRow(trace.events.at(-1), trace, place) };
  };

  it("names the agent, the action, the model and the result, and finishes the row it started", () => {
    const agent = row("agent", { agent: "requisition_agent" }).id;
    const started = row("model_call", { parent: agent, model: "default", endpoint: "/llm/default/chat/completions" });
    expect(started.row).toMatchObject({ key: started.id, who: "Requisition agent", what: "Asked the model", model: expect.stringContaining("/llm/default"), result: "Running…" });
    trace.end(started.id, { toolCalls: ["website_create_requisition"], respModel: "small-model" });
    expect(activityRow(trace.events.at(-1), trace, place)).toMatchObject({ key: started.id, model: expect.stringMatching(/^small-model via/), result: "Next step: Create the request" });
    const peer = row("agent", { agent: "front_desk", origin: "pr-1.spendwrit-pv-supplier-b.pages.dev" }).id;
    expect(row("model_call", { parent: peer, model: "m", routerHost: "router.test" }, {}).row).toMatchObject({ who: "Supplier B: Front desk", model: "m via router.test (your own router)", result: "Wrote an answer" });
  });

  it("tells apart done, declined, refused, blocked and unknown writes", () => {
    // Receipts as the runtime traces them: cut to 240 characters, which ends before the state.
    const result = (receipt: object) => {
      const { status, result: r } = receipt as Any;
      const outcomes = new Map([[summary.request_id, { status, ...r }]]);
      const whole = JSON.stringify({ action: "https://pr-16.spendwrit-pv-buyer.pages.dev/spendwrit_buyer#request_quotes", requestId: summary.request_id, status, result: { ok: true, status: 201, request_id: summary.request_id, receipt_id: "rcpt_000000000000", ...r } });
      const id = trace.start("tool", { origin: "buyer.test", tool: "website_request_quotes", toolKind: "website" });
      trace.end(id, { resultPreview: whole.slice(0, 240) });
      return activityRow(trace.events.at(-1), trace, { ...place, outcomes });
    };
    const preview = (resultPreview: string) => row("tool", { tool: "website_request_quotes", toolKind: "website" }, { resultPreview }).row;
    expect(result({ status: "succeeded", result: { state: "quotes_requested" } })).toMatchObject({ what: "Ask suppliers for quotes", result: "Done", tone: "plain" });
    // Looking up a stopped request works; only a write that has no known outcome is told as one.
    trace.end(trace.start("tool", { origin: "buyer.test", tool: "website_get_request_status", toolKind: "website" }), { resultPreview: `{"requestId":"${summary.request_id}"` });
    expect(activityRow(trace.events.at(-1), trace, { ...place, outcomes: new Map([[summary.request_id, { status: "succeeded", state: "outcome_unknown" }]]) }).result).toBe("Done");
    expect(preview('{"status":"cancelled"}').result).toBe("Not sent: you declined");
    expect(preview('{"status":"succeeded","result":{"ok":true').result).toBe("Answered"); // the rest is unknown, so not "Done"
    expect(result({ status: "succeeded", result: { ok: false, reason_code: "KILL_SWITCH_ACTIVE" } }).result).toBe("Refused. The kill switch is on, so nothing can be bought.");
    expect(result({ status: "succeeded", result: { state: "blocked" } })).toMatchObject({ result: "Blocked by policy", tone: "bad" });
    expect(preview('{"status":"unknown"}').result).toMatch(/^Outcome unknown/);
    expect(row("tool", { tool: "website_get_decision", toolKind: "website" }, { status: "error", error: "HTTP 500: PRIVATE-TEXT" }).row).toMatchObject({ result: "Failed: HTTP 500", tone: "bad" });
  });

  it("tells when this page's own checks stopped a question or set an answer aside", () => {
    const note = (kind: string, fields: object) => { trace.note(kind, fields); return activityRow(trace.events.at(-1), trace, place); };
    expect(note("supplier_question_refused", { peerOrigin: "spendwrit-supplier-a.test", problems: ["PRIVATE"] })).toMatchObject({ what: "Stopped a question to Supplier A (spendwrit-supplier-a.test)", result: "Not sent: it held something suppliers must not see" });
    expect(note("supplier_answer_replaced", { peerOrigin: "spendwrit-supplier-b.test", reason: "catalogue not read" })).toMatchObject({ result: "Its catalogue was not read" });
  });

  it("shows no message, question, argument or answer", () => {
    const secret = "PRIVATE-TEXT";
    const rows = [
      row("run", { input: secret }, { answerPreview: secret }), row("tool", { tool: "website_create_requisition", toolKind: "website", args: { a: secret } }, { resultPreview: `{"status":"succeeded","x":"${secret}"}` }),
      row("tool", { tool: "verify_receipt", toolKind: "MCP", args: secret }, { resultPreview: secret }), row("remote_call", { peerOrigin: "spendwrit-supplier-a.test", requestPayload: { user_message: { text: secret } } }, { responsePreview: secret }),
      row("agent_result", { text: secret }),
    ];
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(rows.slice(0, 4).every((r) => r.row)).toBe(true);
  });

  it("removes the visitor's key and anything shaped like one", () => {
    const redact = redactor(() => "my-odd-key");
    expect(redact("bad my-odd-key, sk-test-ABCDEFGH1234, Bearer abc.def")).toBe("bad (hidden), (hidden), Bearer (hidden)");
  });

  it("writes tools and sites in words", () => {
    expect(toolLabel("mcp_check_purchase_authority")).toBe("Check whether a purchase would be allowed");
    expect(toolLabel("some_tool")).toBe("Some tool");
    expect(toolLabel("website_get_catalogue")).toBe("Read the catalogue");
    expect(row("tool", { tool: "spendwrit_supplier_a", toolKind: "agent" }).row).toMatchObject({ what: "Handed over to Supplier A" });
    expect(toolLabel("website_get_something")).toBe("Get something");
    expect(siteLabel("evil.test")).toBe("evil.test");
  });
});
