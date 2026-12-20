import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { REASON_CODES } from "../src/reason-codes.js";
import { PACKAGE_ROOT, listFiles, pointer, readJson, walkJson } from "./helpers.js";

/** Non-money numbers that may be fractional (probabilities). */
const FRACTIONAL_KEYS = new Set(["confidence", "threshold"]);
const REASON_KEYS = new Set(["reason_code", "reason_codes", "expected_reason_code", "forbidden_reason_codes"]);

function jsonDocuments(): { file: string; data: unknown }[] {
  const files = ["fixtures", "catalogue", "site-actions", "mcp"].flatMap((dir) => listFiles(dir)).filter((file) => file.endsWith(".json"));
  const docs = files.map((file) => ({ file, data: readJson(file) }));
  docs.push({ file: "openapi/authority.yaml", data: parse(readFileSync(join(PACKAGE_ROOT, "openapi/authority.yaml"), "utf8")) as unknown });
  return docs;
}

/** Paths where a float is the defect under test: an invalid fixture or must-reject case that says so. */
function allowedFloatPaths(file: string, data: unknown): string[] {
  if (file.startsWith("fixtures/invalid/")) {
    const fixture = data as { expect: { keyword: string; instancePath: string } };
    return fixture.expect.keyword === "type" ? [`/instance${fixture.expect.instancePath}`] : [];
  }
  if (file === "fixtures/must-reject/mandates.json") {
    const doc = data as { cases: { expected_reason_code: string }[] };
    return doc.cases.flatMap((entry, index) => (entry.expected_reason_code === "MANDATE_FLOAT_AMOUNT" ? [`/cases/${index}/input/mandate/claims/spendwrit/amount/amount_minor`] : []));
  }
  return [];
}

describe("money is integer minor units everywhere", () => {
  it("no float appears in any fixture, catalogue, site action, MCP or OpenAPI file, except as a stated defect", () => {
    const offenders: string[] = [];
    for (const { file, data } of jsonDocuments()) {
      const allowed = allowedFloatPaths(file, data);
      walkJson(data, (value, path) => {
        if (typeof value === "number" && !Number.isInteger(value)) {
          const key = path[path.length - 1];
          const where = pointer(path);
          const isProbability = typeof key === "string" && FRACTIONAL_KEYS.has(key) && !file.includes("must-reject");
          if (!isProbability && !allowed.includes(where)) {
            offenders.push(`${file}${where} = ${value}`);
          }
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("the stated float defects really are floats (float money is tested, not just absent)", () => {
    let floats = 0;
    for (const { file, data } of jsonDocuments()) {
      for (const path of allowedFloatPaths(file, data)) {
        let cursor: unknown = data;
        for (const part of path.split("/").slice(1)) {
          cursor = (cursor as Record<string, unknown>)[part];
        }
        if (typeof cursor === "number" && !Number.isInteger(cursor)) {
          floats += 1;
        }
      }
    }
    expect(floats).toBeGreaterThanOrEqual(6);
  });
});

describe("reason codes", () => {
  it("every reason code referenced in valid fixtures, must-reject cases, OpenAPI, MCP and site actions exists in the catalogue", () => {
    const known = new Set<string>(REASON_CODES);
    const unknown: string[] = [];
    for (const { file, data } of jsonDocuments()) {
      if (file.startsWith("fixtures/invalid/")) {
        continue;
      }
      walkJson(data, (value, path) => {
        const key = path[path.length - 1];
        const parent = path[path.length - 2];
        const inReasonKey = (typeof key === "string" && REASON_KEYS.has(key)) || (typeof parent === "string" && REASON_KEYS.has(parent));
        if (inReasonKey && typeof value === "string" && /^[A-Z][A-Z0-9_]+$/.test(value) && !known.has(value)) {
          unknown.push(`${file}${pointer(path)} = ${value}`);
        }
      });
    }
    expect(unknown).toEqual([]);
  });

  it("invalid fixtures use an unknown code only where the stated defect is that code", () => {
    const known = new Set<string>(REASON_CODES);
    for (const file of listFiles("fixtures/invalid")) {
      const fixture = readJson(file) as { expect: { keyword: string; instancePath: string }; instance: unknown };
      walkJson(fixture.instance, (value, path) => {
        const key = path[path.length - 1];
        const parent = path[path.length - 2];
        const inReasonKey = (typeof key === "string" && REASON_KEYS.has(key)) || (typeof parent === "string" && REASON_KEYS.has(parent)) || key === "code";
        if (inReasonKey && typeof value === "string" && /^[A-Z][A-Z0-9_]+$/.test(value) && !known.has(value)) {
          expect(pointer(path), file).toBe(fixture.expect.instancePath);
        }
      });
    }
  });
});
