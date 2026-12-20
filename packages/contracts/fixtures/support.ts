/**
 * Helpers that build the golden fixtures deterministically. Test support only: the JCS here
 * covers the subset fixtures use (objects, arrays, strings, integers, booleans, null). Production
 * code (WS2, WS3) uses a full RFC 8785 implementation.
 */
import { createHash } from "node:crypto";

export function jcs(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JCS: non-finite number");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => jcs(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(record[key])}`).join(",")}}`;
  }
  throw new Error(`JCS: unsupported value of type ${typeof value}`);
}

export function b64u(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

export function sha256b64u(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

export function sha256b64(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64");
}

/** A 43-character base64url placeholder that is obviously not key material. */
export function placeholder43(label: string): string {
  return `SYNTHETIC_${label}_NOT_A_KEY_${"x".repeat(43)}`.slice(0, 43);
}

/** Stand-in signature bytes: base64url of a readable label. Never a real signature. */
export function fakeSignature(label: string): string {
  return b64u(`synthetic-signature-placeholder:${label}`);
}

export function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

/** Detached JWS (header..signature) over JCS(payload). Signature is a placeholder. */
export function detachedJws(header: Record<string, string>, label: string): string {
  return `${b64u(JSON.stringify(header))}..${fakeSignature(label)}`;
}

/** Compact JWS header.payload.signature with a JCS payload and a placeholder signature. */
export function compactJws(header: Record<string, string>, payload: unknown, label: string): string {
  return `${b64u(JSON.stringify(header))}.${b64u(jcs(payload))}.${fakeSignature(label)}`;
}

/** Deep clone of JSON data. */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Return a clone with the value at a JSON-pointer-like path replaced (undefined deletes it). */
export function mutate(value: unknown, path: (string | number)[], replacement: unknown): unknown {
  const copy = clone(value);
  if (path.length === 0) {
    return replacement;
  }
  let cursor = copy as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    cursor = cursor[key] as Record<string | number, unknown>;
  }
  const last = path[path.length - 1] as string | number;
  if (replacement === undefined) {
    if (Array.isArray(cursor)) {
      cursor.splice(Number(last), 1);
    } else {
      delete cursor[last];
    }
  } else {
    cursor[last] = replacement;
  }
  return copy;
}
