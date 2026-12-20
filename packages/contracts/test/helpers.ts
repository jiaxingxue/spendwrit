import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { SCHEMA_NAMES, schemaId, type SchemaName } from "../src/schemas.js";

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function readJson(relativePath: string): unknown {
  return JSON.parse(readFileSync(join(PACKAGE_ROOT, relativePath), "utf8")) as unknown;
}

/** Every file under a package-relative directory, as package-relative paths. */
export function listFiles(relativeDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        out.push(relative(PACKAGE_ROOT, full).split("\\").join("/"));
      }
    }
  };
  walk(join(PACKAGE_ROOT, relativeDir));
  return out.sort();
}

export function loadSchema(name: SchemaName): Record<string, unknown> {
  return readJson(`schemas/${name}.json`) as Record<string, unknown>;
}

/** Custom annotation keywords the schemas use; registered so strict mode accepts them. */
export const ANNOTATION_KEYWORDS = [
  { keyword: "x-unverified", schemaType: "boolean" },
  { keyword: "x-mapping", schemaType: "object" }
] as const;

const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => Ajv2020;

/** Ajv (draft 2020-12, strict mode, all errors) with every contract schema registered. */
export function createAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  for (const keyword of ANNOTATION_KEYWORDS) {
    ajv.addKeyword({ keyword: keyword.keyword, schemaType: keyword.schemaType });
  }
  for (const name of SCHEMA_NAMES) {
    ajv.addSchema(loadSchema(name));
  }
  return ajv;
}

let shared: Ajv2020 | undefined;
export function sharedAjv(): Ajv2020 {
  shared ??= createAjv();
  return shared;
}

/** Validator for a schema, or for one of its $defs. */
export function validatorFor(name: SchemaName, def?: string): ValidateFunction {
  const ref = def === undefined ? schemaId(name) : `${schemaId(name)}#/$defs/${def}`;
  const validate = sharedAjv().getSchema(ref);
  if (validate === undefined) {
    throw new Error(`No schema for ${ref}`);
  }
  return validate;
}

/** Split a fixture file name "<def>--<case>" into its $def, or no $def for "<case>". */
export function fixtureTarget(fileName: string): { def?: string; caseName: string } {
  const base = fileName.replace(/\.json$/, "");
  const index = base.indexOf("--");
  return index === -1 ? { caseName: base } : { def: base.slice(0, index), caseName: base.slice(index + 2) };
}

export function describeErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).map((error) => `${error.instancePath || "/"} ${error.keyword}: ${error.message ?? ""}`).join("; ");
}

/** Depth-first walk over JSON data, calling visit(value, path). */
export function walkJson(value: unknown, visit: (value: unknown, path: (string | number)[]) => void, path: (string | number)[] = []): void {
  visit(value, path);
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkJson(item, visit, [...path, index]));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      walkJson(item, visit, [...path, key]);
    }
  }
}

export function pointer(path: (string | number)[]): string {
  return path.map((part) => `/${String(part).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}
