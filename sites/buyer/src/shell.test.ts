// The Buyer Desk shell implements the skeleton's part of tests/e2e/SELECTORS.md: synthetic
// data labels, the labelled persona switch placeholder and the Agent files footer links.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../public/index.html"), "utf8");
const testid = (id: string) => new RegExp(`data-testid="${id}"`);

describe("Buyer Desk shell", () => {
  it("shows the SANDBOX / Synthetic data banner", () => {
    expect(html).toMatch(/data-testid="synthetic-data-banner"[^>]*>SANDBOX, no real money · Synthetic data</);
  });

  it("has a labelled persona switch with the five personas and a current-persona line", () => {
    expect(html).toMatch(/<label for="persona-switch">/);
    const select = html.match(/<select id="persona-switch" data-testid="persona-switch"[\s\S]*?<\/select>/)?.[0] ?? "";
    expect([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])).toEqual(["requester", "manager", "receiver", "owner", "solo-owner"]);
    expect(html).toMatch(testid("persona-current"));
  });

  it("links the Agent files from the footer", () => {
    expect(html).toMatch(/data-testid="agent-files-manifest" href="\.\/agent-manifest\.json"/);
    expect(html).toMatch(/data-testid="agent-files-network" href="\.\/spendwrit_buyer\.network\.json"/);
  });

  it("loads no third-party script and no inline script", () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toMatch(/src="\.\/site\.js"/);
    expect(scripts[0]![2]!.trim()).toBe("");
  });
});
