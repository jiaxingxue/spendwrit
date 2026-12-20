import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { PACKAGE_ROOT, readJson } from "./helpers.js";

export type Json = Record<string, unknown>;

export const OPENAPI_PATH = "openapi/authority.yaml";
export const doc = parse(readFileSync(join(PACKAGE_ROOT, OPENAPI_PATH), "utf8")) as Json;
export const METHODS = ["get", "put", "post", "patch", "delete"] as const;
export const WRITE_METHODS = new Set(["put", "post", "patch", "delete"]);

export function resolvePointer(root: unknown, fragment: string): unknown {
  if (fragment === "" || fragment === "/") {
    return root;
  }
  let cursor = root;
  for (const raw of fragment.replace(/^\//, "").split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cursor === null || typeof cursor !== "object" || !(key in (cursor as Json))) {
      return undefined;
    }
    cursor = (cursor as Json)[key];
  }
  return cursor;
}

/** Resolve a $ref found in openapi/authority.yaml (local or relative file). */
export function resolveRef(ref: string): unknown {
  const [file, fragment = ""] = ref.split("#");
  if (file === "" || file === undefined) {
    return resolvePointer(doc, fragment);
  }
  const relativePath = join("openapi", file);
  if (!existsSync(join(PACKAGE_ROOT, relativePath))) {
    return undefined;
  }
  return resolvePointer(readJson(relativePath), fragment);
}

export function deref<T>(value: unknown): T {
  let current = value as Json;
  while (current !== undefined && typeof current.$ref === "string") {
    current = resolveRef(current.$ref) as Json;
  }
  return current as T;
}

export function operations(): { path: string; method: string; op: Json }[] {
  const out: { path: string; method: string; op: Json }[] = [];
  for (const [path, item] of Object.entries(doc.paths as Json)) {
    for (const method of METHODS) {
      const op = (item as Json)[method];
      if (op !== undefined) {
        out.push({ path, method, op: op as Json });
      }
    }
  }
  return out;
}

/** Map relative schema refs to $ids so ajv can compile OpenAPI component schemas. */
export function toIdRefs(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value).replace(/"\$ref":"\.\.\/schemas\/([a-z-]+\.json)(#[^"]*)?"/g, (_match, file: string, fragment?: string) => `"$ref":"https://spendwrit.dev/contracts/v1/${file}${fragment ?? ""}"`)
  ) as unknown;
}

