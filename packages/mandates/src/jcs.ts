/**
 * JSON Canonicalization Scheme (RFC 8785).
 *
 * - Numbers: the ECMAScript Number serialization (RFC 8785 §3.2.2.3), which is what
 *   JSON.stringify produces for finite numbers; -0 becomes 0. NaN and Infinity are rejected.
 * - Strings: RFC 8785 §3.2.2.2 escaping (\b \t \n \f \r \" \\ and \u00xx lower-case for the
 *   other controls; everything else literal). Lone surrogates are rejected (I-JSON, §3.2.2.2).
 * - Objects: members sorted by their UTF-16 code units (§3.2.3), recursively.
 * - Only JSON data: plain objects, arrays, strings, finite numbers, booleans, null. undefined
 *   members are dropped as JSON.stringify drops them; undefined in arrays, functions, symbols,
 *   bigints and non-plain objects throw.
 */

export class JcsError extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new JcsError("JCS: lone surrogate in string");
  // JSON.stringify (ES2019+) escapes exactly the RFC 8785 set once lone surrogates are excluded.
  return JSON.stringify(value);
}

function serializeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new JcsError("JCS: non-finite number");
  return Object.is(value, -0) ? "0" : JSON.stringify(value);
}

export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return serializeString(value);
    case "number":
      return serializeNumber(value);
    case "object":
      break;
    default:
      throw new JcsError(`JCS: unsupported ${typeof value}`);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        if (item === undefined) throw new JcsError("JCS: undefined array element");
        return canonicalize(item);
      })
      .join(",")}]`;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new JcsError("JCS: not a plain object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // UTF-16 code unit order
  return `{${keys.map((key) => `${serializeString(key)}:${canonicalize(record[key])}`).join(",")}}`;
}
