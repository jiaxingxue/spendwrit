import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { GENERATED_DIRS, buildGeneratedFiles, serialize } from "../fixtures/build.js";
import { PACKAGE_ROOT, listFiles } from "./helpers.js";

// The JSON fixtures are generated from typed TypeScript (fixtures/*.ts). To regenerate after
// editing the sources: SPENDWRIT_WRITE_FIXTURES=1 npx vitest run --project contracts fixtures-sync
const WRITE = process.env.SPENDWRIT_WRITE_FIXTURES === "1";

describe("generated JSON files are in sync with their typed sources", () => {
  const files = buildGeneratedFiles();

  if (WRITE) {
    it("writes the generated files", () => {
      for (const [path, value] of files) {
        const full = join(PACKAGE_ROOT, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, serialize(value));
      }
      expect(files.size).toBeGreaterThan(0);
    });
    return;
  }

  it("no stray files in generated directories", () => {
    const onDisk = GENERATED_DIRS.flatMap((dir) => listFiles(dir)).filter((file) => file.endsWith(".json"));
    expect(onDisk.sort()).toEqual([...files.keys()].sort());
  });

  it.each([...files.keys()])("%s matches its source", (path) => {
    const text = readFileSync(join(PACKAGE_ROOT, path), "utf8");
    expect(text).toBe(serialize(files.get(path)));
  });
});
