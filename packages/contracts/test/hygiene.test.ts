import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_ROOT, listFiles, readJson, walkJson } from "./helpers.js";

const TEXT_FILES = listFiles(".").filter((file) => !file.startsWith("node_modules/") && /\.(json|ts|yaml|md)$/.test(file));

describe("package hygiene", () => {
  it("never says 'latest' for a version", () => {
    const hits = TEXT_FILES.filter((file) => !file.startsWith("test/") && /\blatest\b/i.test(readFileSync(join(PACKAGE_ROOT, file), "utf8")));
    expect(hits).toEqual([]);
  });

  it("contains no private key material", () => {
    const privateMembers = new Set(["d", "p", "q", "dp", "dq", "qi", "k"]);
    for (const file of TEXT_FILES) {
      const text = readFileSync(join(PACKAGE_ROOT, file), "utf8");
      expect(text, file).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
      if (file.endsWith(".json") && !file.startsWith("fixtures/invalid/")) {
        walkJson(readJson(file), (value, path) => {
          const key = path[path.length - 1];
          if (typeof key === "string" && privateMembers.has(key) && typeof value === "string") {
            const parent = path.slice(0, -1);
            expect(parent.some((part) => part === "jwk" || part === "keys"), `${file} ${path.join(".")}`).toBe(false);
          }
        });
      }
    }
  });

  it("has no actions.json (site actions live in the manifest actions block)", () => {
    expect(TEXT_FILES.filter((file) => file.endsWith("/actions.json") || file === "actions.json")).toEqual([]);
  });

  it("cards appear only as ic_ references, never as card numbers", () => {
    for (const file of TEXT_FILES.filter((entry) => entry.endsWith(".json"))) {
      const text = readFileSync(join(PACKAGE_ROOT, file), "utf8");
      const digits = text.match(/\b[0-9]{13,19}\b/g) ?? [];
      // 2^53-1 is the UCP amount maximum, not a card number.
      expect(digits.filter((run) => run !== "9007199254740991" && !/^0+$/.test(run)), file).toEqual([]);
    }
  });

  it("states that all fixture data is synthetic", () => {
    expect(readFileSync(join(PACKAGE_ROOT, "fixtures/README.md"), "utf8")).toMatch(/synthetic/i);
  });
});
