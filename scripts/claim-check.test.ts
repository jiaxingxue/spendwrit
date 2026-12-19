import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = join(__dirname, "claim-check.mjs");
const dirs: string[] = [];

interface Finding {
  file: string;
  line: number;
  rule: string;
}

function run(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "claim-check-"));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  const res = spawnSync("node", [script, "--root", root, "--json"], {
    encoding: "utf8",
  });
  const out = JSON.parse(res.stdout) as { ok: boolean; findings: Finding[] };
  return {
    status: res.status,
    findings: out.findings,
    rules: out.findings.map((f) => f.rule),
  };
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const bad = (text: string, rule: string, file = "docs/a.md") => {
  const r = run({ [file]: text });
  expect(r.rules).toContain(rule);
  expect(r.status).toBe(1);
  expect(r.findings[0]).toMatchObject({ file, line: 1 });
};
const good = (text: string, file = "docs/a.md") => {
  const r = run({ [file]: text });
  expect(r.findings).toEqual([]);
  expect(r.status).toBe(0);
};

describe("latest-version", () => {
  it.each([
    "We follow the latest UCP.",
    "UCP latest is used here.",
    "See the latest version of MCP.",
  ])("flags %s", (t) => bad(t, "latest-version"));
  it("allows pinned wording and unrelated latest", () => {
    good("We use UCP 2026-08-25. The latest news is good.");
  });
});

describe("unpinned-version", () => {
  it.each([
    "UCP checkout works.",
    "ACP is beta.",
    "MCP is read-only.",
    "AP2 mandates are signed.",
    "A2A cards exist.",
    "The MVP Profile is the target.",
    "Web Bot Auth signs requests.",
  ])("flags %s", (t) => bad(t, "unpinned-version"));
  it("passes with the pin in the same sentence", () => {
    good(
      "UCP 2026-08-25 and ACP 2026-04-17 and MCP 2026-07-28. AP2 v0.2 now at FIDO. A2A 1.0.x card. MVP Profile 0.3 is the target. Web Bot Auth -01 signs requests.",
    );
  });
  it("does not accept a pin in another sentence", () => {
    bad("UCP is used. It is 2026-08-25.", "unpinned-version");
  });
  it("ignores inline code and urls", () => {
    good("Run `ucp` via https://example.com/UCP/path and the `MCP` flag.");
  });
});

describe("banned-claim", () => {
  it.each([
    "Receipts are tamper-proof.",
    "It is tamperproof.",
    "We are PCI compliant.",
    "Production-ready payments today.",
    "It moves real money.",
  ])("flags %s", (t) => bad(t, "banned-claim"));
  it("allows negated wording", () => {
    good(
      "SANDBOX, no real money. Receipts are not tamper-proof. We are not PCI compliant. It detects edits to any recorded receipt.",
    );
  });
});

describe("rfc9421-authority", () => {
  it("flags authority wording", () => {
    bad("RFC 9421 grants the agent authority to buy.", "rfc9421-authority");
    bad("Web Bot Auth -01 authorizes purchases.", "rfc9421-authority");
  });
  it("allows identity, not authority", () => {
    good("RFC 9421 is identity, not authority.");
  });
});

describe("acquiring-simulated", () => {
  it("flags in user-facing files", () => {
    bad(
      "The acquiring leg is live.",
      "acquiring-simulated",
      "sites/buyer/public/index.html",
    );
    bad("Acquirer settles.", "acquiring-simulated", "submission/notes.md");
  });
  it("allows simulated, sim-acquirer and non-user-facing docs", () => {
    good("The acquiring leg is simulated.", "sites/buyer/public/index.html");
    good("Run the sim-acquirer service.", "submission/notes.md");
    good("The acquiring leg is live.", "docs/a.md");
  });
});

describe("not-used-claimed", () => {
  it.each([
    "We implement x402.",
    "SpendWrit uses Rekor.",
    "WebMCP support is included.",
  ])("flags %s", (t) => bad(t, "not-used-claimed"));
  it("allows negation and bare mention", () => {
    good("We do not use WebMCP, x402 or Rekor.");
    good("Not used: WebMCP, x402, Rekor.");
  });
});

describe("ignore marker", () => {
  it("skips a line with a reason", () => {
    good(
      "Receipts are tamper-proof. <!-- claim-check-ignore-line: counter-example -->",
    );
  });
  it("requires a reason", () => {
    bad("Receipts are tamper-proof. claim-check-ignore-line:", "ignore-reason");
  });
  it("only skips its own line", () => {
    const r = run({
      "docs/a.md":
        "ok line claim-check-ignore-line: why\nReceipts are tamper-proof.\n",
    });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]?.line).toBe(2);
  });
});

describe("scope", () => {
  it("skips docs/handoff and out-of-scope files, scans README and packages README", () => {
    expect(
      run({
        "docs/handoff/x.md": "latest UCP tamper-proof",
        "src/a.md": "latest UCP",
        "notes.txt": "latest UCP",
      }).findings,
    ).toEqual([]);
    expect(run({ "README.md": "latest UCP" }).rules).toContain(
      "latest-version",
    );
    expect(run({ "packages/p/README.md": "latest UCP" }).rules).toContain(
      "latest-version",
    );
    expect(run({ "sites/s/page.html": "<p>latest UCP</p>" }).rules).toContain(
      "latest-version",
    );
  });
});

describe("devpost keywords", () => {
  const all =
    "procurement, purchase approval, spending authority, UCP checkout, AP2 mandates (UCP 2026-08-25, AP2 v0.2), prompt-injection defence, agentic commerce, audit receipts. Model is site-funded and rate-limited.";
  it("passes with all keywords, case-insensitively", () => {
    const r = run({ "submission/devpost.md": all.toUpperCase() });
    expect(r.rules).not.toContain("devpost-keyword");
    good(all, "submission/devpost.md");
  });
  it("flags each missing keyword", () => {
    const r = run({
      "submission/devpost.md": all
        .replace("audit receipts", "logs")
        .replace("rate-limited", "capped"),
    });
    expect(r.findings.filter((f) => f.rule === "devpost-keyword")).toHaveLength(
      2,
    );
    expect(r.status).toBe(1);
  });
  it("does nothing without devpost.md", () => {
    good("procurement");
  });
});

describe("output", () => {
  it("prints file:line [rule] in text mode and exits 1", () => {
    const root = mkdtempSync(join(tmpdir(), "claim-check-"));
    dirs.push(root);
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/a.md"), "x\n\nlatest UCP\n");
    const res = spawnSync("node", [script, "--root", root], {
      encoding: "utf8",
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("docs/a.md:3 [latest-version]");
  });
});

describe("review fixes", () => {
  const lineOf = (files: Record<string, string>, rule: string) =>
    run(files).findings.find((f) => f.rule === rule)?.line;

  it("joins hard-wrapped lines: pin on the next line is accepted", () => {
    good("We build on UCP\n2026-08-25 for checkout.\n");
  });
  it("joins wrapped negation", () => {
    good("There is no real\nmoney anywhere.\n");
    bad("This moves real\nmoney.", "banned-claim");
  });
  it("reports the line where the sentence starts", () => {
    expect(
      lineOf(
        { "docs/a.md": "Intro.\n\nFine text.\nUCP is\nused.\n" },
        "unpinned-version",
      ),
    ).toBe(4);
  });
  it("splits several sentences on one line", () => {
    const r = run({ "docs/a.md": "UCP 2026-08-25 is fine. ACP is not.\n" });
    expect(r.rules).toEqual(["unpinned-version"]);
  });
  it("does not merge list items or headings into one paragraph", () => {
    bad("- UCP\n- 2026-08-25", "unpinned-version");
    bad("# UCP\n2026-08-25 here.", "unpinned-version");
  });

  it.each([
    "Web Bot Auth -01 is not optional and authorizes the agent.",
    "RFC 9421 does not hide that it grants permission to the agent.",
    "We do not hide that we use Rekor.",
    "x402 is not hard to add, but we ship x402.",
  ])("negation window: flags %s", (t) => {
    const r = run({ "docs/a.md": t });
    expect(r.rules.some((x) => /authority|not-used/.test(x))).toBe(true);
  });
  it.each([
    "RFC 9421 is identity, not authority.",
    "Web Bot Auth -01 does not authorize anything.",
    "We do not use Rekor.",
    "x402 is not implemented.",
    "WebMCP: we do not currently support it.",
  ])("negation window: allows %s", (t) => {
    const r = run({ "docs/a.md": t });
    expect(r.rules.filter((x) => /authority|not-used/.test(x))).toEqual([]);
  });

  it.each([
    "ucp checkout works.",
    "Mcp is read-only.",
    "ap2 mandates.",
    "a2a cards.",
  ])("case-insensitive acronym: flags %s", (t) => bad(t, "unpinned-version"));
  it("does not treat identifiers as acronym mentions", () => {
    good("See ucp_checkout, the /mcp/ route, a2a.json and @mcp/sdk.");
  });

  it.each([
    "A2A 1.05 card.",
    "A2A 11.0 card.",
    "MVP Profile 0.35 is the target.",
    "MVP Profile 10.3 is the target.",
    "UCP 2026-08-250 here.",
  ])("anchored pins reject %s", (t) => bad(t, "unpinned-version"));
  it("anchored pins accept exact versions", () => {
    good("A2A 1.0 card. A2A 1.0.x card. MVP Profile 0.3 target. A2A 1.0.");
  });

  it("applies acquiring-simulated to README.md", () => {
    bad("The acquiring leg is live.", "acquiring-simulated", "README.md");
    good("The acquiring leg is simulated.", "README.md");
  });
  it("production-ready payments negation", () => {
    bad("We offer production-ready payments.", "banned-claim");
    good("This is not production-ready payments.");
  });
  it("ignore-reason for the HTML-comment form", () => {
    bad("<!-- claim-check-ignore-line: -->", "ignore-reason");
    bad("<!-- claim-check-ignore-line:   -->", "ignore-reason");
    good("latest UCP <!-- claim-check-ignore-line: pinned elsewhere -->");
  });
});
