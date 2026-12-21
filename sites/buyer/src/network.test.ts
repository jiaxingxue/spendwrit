// The published network is built from network/spendwrit_buyer.hocon by scripts/build.mjs
// with the pinned runtime's parser and validator (design §2.1, §2.2; spec §2, §3.1).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import contract from "../../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const SITE = resolve(import.meta.dirname, "..");
const build = (): Promise<Any> => import(new URL("../scripts/build.mjs", import.meta.url).href);
const manifest = JSON.parse(readFileSync(join(SITE, "public/agent-manifest.json"), "utf8"));
const published = JSON.parse(readFileSync(join(SITE, "public/spendwrit_buyer.network.json"), "utf8"));

describe("spendwrit_buyer network build", () => {
  it("the committed network JSON is exactly the build of the HOCON source and passes every check", () => {
    const out = execFileSync(process.execPath, [join(SITE, "scripts/build.mjs"), "--check"], { encoding: "utf8" });
    expect(out).toMatch(/^ok:/);
  });

  it("finds no problem in the published network", async () => {
    expect(await (await build()).networkProblems(published, manifest, contract)).toEqual([]);
  });

  it("rejects a duplicate agent name (runtime validator with the SpendWrit patch)", async () => {
    const dup = { ...published, tools: [...published.tools, published.tools[1]] };
    expect(await (await build()).networkProblems(dup, manifest, contract)).toContain("Duplicate agent or tool name 'requisition_agent'.");
  });

  it("rejects a website_* tool that is not a declared action, and a partner outside allowed_peers", async () => {
    const tools = structuredClone(published.tools);
    tools[0].tools.push("website_pay_invoice", "https://evil.example/net");
    const problems = await (await build()).networkProblems({ ...published, tools }, manifest, contract);
    expect(problems).toContain("website_pay_invoice is not in actions.agentTools");
    expect(problems).toContain("front_desk calls https://evil.example/net, whose origin is not in allowed_peers");
  });

  it("writes public/site-actions.js from the frozen contract", async () => {
    const text: string = (await build()).siteActionsModule(contract);
    expect(text).toContain('import { registerContractActions } from "./actions/dispatch.js";');
    expect(text).toContain("export async function registerActions(actions)");
    expect(text).toContain(JSON.stringify(contract.actions));
  });
});
