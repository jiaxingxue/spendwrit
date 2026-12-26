// The vendored runtime is exactly the upstream runtime at the spec pin (MVP Profile 0.3,
// agentic-web c664b0f) plus runtime/write-confirm.patch, and nothing else. Offline: the
// upstream SHA-256 digests are recorded in runtime/pin.json.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const RUNTIME = resolve(import.meta.dirname, "../../runtime");
const pin = JSON.parse(readFileSync(join(RUNTIME, "pin.json"), "utf8")) as { commit: string; path: string; patch: string; sha256sums: string[] };
const upstream: Record<string, string> = Object.fromEntries(pin.sha256sums.map((line) => { const [digest, file] = line.split("  "); return [file!, digest!]; }));
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const digests = (dir: string) => Object.fromEntries(walk(dir).map((f) => [relative(dir, f).split("\\").join("/"), createHash("sha256").update(readFileSync(f)).digest("hex")]));
const patchText = readFileSync(join(RUNTIME, pin.patch), "utf8");
const patched = [...patchText.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]).sort();

describe("pinned runtime (sites/buyer/runtime)", () => {
  const work = mkdtempSync(join(tmpdir(), "spendwrit-runtime-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("is pinned to agentic-web c664b0f, the spec pin", () => {
    expect(pin.commit).toMatch(/^c664b0f[0-9a-f]{33}$/);
    expect(pin.path).toBe("skills/agentify-website/runtime");
  });

  it("vendor/ minus write-confirm.patch is byte-for-byte the upstream runtime", () => {
    const copy = join(work, "vendor");
    cpSync(join(RUNTIME, "vendor"), copy, { recursive: true });
    execFileSync("git", ["apply", "-R", join(RUNTIME, pin.patch)], { cwd: copy, stdio: "pipe" });
    expect(digests(copy)).toEqual(upstream);
  });

  it("the patch is small and touches only the dispatch, dialog, validation and notice files", () => {
    expect(patched).toEqual(["action-transport.js", "actions.js", "index.js", "kernel.js", "runner.js"]);
    const changed = patchText.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;
    expect(changed).toBeLessThan(160);
  });

  it("every file the patch does not touch is unchanged from upstream", () => {
    const now = digests(join(RUNTIME, "vendor"));
    for (const [file, digest] of Object.entries(upstream)) {
      if (!patched.includes(file)) expect(now[file], file).toBe(digest);
    }
    expect(Object.keys(now).sort()).toEqual(Object.keys(upstream).sort());
  });

  it("each patched file says at its top that SpendWrit changed it", () => {
    for (const file of patched) {
      const head = readFileSync(join(RUNTIME, "vendor", file!), "utf8").split("\n").slice(0, 6).join("\n");
      expect(head, file).toMatch(/Changed by SpendWrit/);
    }
  });
});
