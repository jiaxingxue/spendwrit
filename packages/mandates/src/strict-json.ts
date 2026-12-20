/**
 * A strict JSON reader for signed tokens. JSON.parse keeps the last of duplicate member names and
 * silently turns 478080.0 into 478080, so a verifier using it could see a different document from
 * the one the signer meant. This reader rejects duplicate member names, and with integersOnly it
 * rejects every number literal that has a fraction or exponent part or is outside the safe-integer
 * range (SpendWrit mandate payloads carry only integers: amounts in minor units, NumericDates).
 */

export class DuplicateMemberError extends Error {}
export class NonIntegerNumberError extends Error {}

export interface StrictJsonOptions {
  integersOnly?: boolean;
  maxDepth?: number;
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WS = /[ \t\n\r]*/y;

export function parseStrictJson(text: string, options: StrictJsonOptions = {}): unknown {
  const maxDepth = options.maxDepth ?? 32;
  let pos = 0;

  const skip = (): void => {
    WS.lastIndex = pos;
    WS.exec(text);
    pos = WS.lastIndex;
  };
  const fail = (msg: string): never => {
    throw new SyntaxError(`strict JSON: ${msg} at ${pos}`);
  };

  const readString = (): string => {
    const start = pos;
    pos += 1; // opening quote
    for (;;) {
      if (pos >= text.length) fail("unterminated string");
      const code = text.charCodeAt(pos);
      if (code === 0x22) break;
      if (code < 0x20) fail("control character in string");
      pos += code === 0x5c ? 2 : 1;
    }
    pos += 1;
    // The token is well delimited; JSON.parse handles escapes (and rejects bad ones).
    return JSON.parse(text.slice(start, pos)) as string;
  };

  const readValue = (depth: number): unknown => {
    if (depth > maxDepth) fail("nesting too deep");
    skip();
    const ch = text[pos];
    if (ch === "{") {
      pos += 1;
      // defineProperty keeps a "__proto__" member an own data property.
      const out: Record<string, unknown> = {};
      const seen = new Set<string>();
      skip();
      if (text[pos] === "}") {
        pos += 1;
        return out;
      }
      for (;;) {
        skip();
        if (text[pos] !== '"') fail("expected member name");
        const key = readString();
        if (seen.has(key)) throw new DuplicateMemberError(`duplicate member name ${JSON.stringify(key)}`);
        seen.add(key);
        skip();
        if (text[pos] !== ":") fail("expected ':'");
        pos += 1;
        Object.defineProperty(out, key, { value: readValue(depth + 1), enumerable: true, writable: true, configurable: true });
        skip();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "}") {
          pos += 1;
          break;
        }
        fail("expected ',' or '}'");
      }
      return out;
    }
    if (ch === "[") {
      pos += 1;
      const out: unknown[] = [];
      skip();
      if (text[pos] === "]") {
        pos += 1;
        return out;
      }
      for (;;) {
        out.push(readValue(depth + 1));
        skip();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          break;
        }
        fail("expected ',' or ']'");
      }
      return out;
    }
    if (ch === '"') return readString();
    if (text.startsWith("true", pos)) {
      pos += 4;
      return true;
    }
    if (text.startsWith("false", pos)) {
      pos += 5;
      return false;
    }
    if (text.startsWith("null", pos)) {
      pos += 4;
      return null;
    }
    NUMBER.lastIndex = pos;
    const match = NUMBER.exec(text);
    if (!match || match[0].length === 0 || match[0] === "-") fail("unexpected token");
    const literal = (match as RegExpExecArray)[0];
    pos += literal.length;
    const value = Number(literal);
    if (options.integersOnly && (/[.eE]/.test(literal) || !Number.isSafeInteger(value))) {
      throw new NonIntegerNumberError(`number ${literal} is not an integer literal`);
    }
    if (!Number.isFinite(value)) fail("number out of range");
    return value;
  };

  const value = readValue(0);
  skip();
  if (pos !== text.length) fail("trailing data");
  return value;
}
