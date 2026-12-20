import { describe, expect, it } from "vitest";
import { canonicalize, JcsError } from "./jcs.js";
import { parseStrictJson, DuplicateMemberError, NonIntegerNumberError } from "./strict-json.js";
import { b64uDecode, b64uEncode, sha256B64u } from "./encoding.js";

function fromHex(hex: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
}

describe("JCS (RFC 8785)", () => {
  it("canonicalizes the §3.2.2 example", () => {
    const input = JSON.parse('{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}');
    expect(canonicalize(input)).toBe('{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
  });

  it("sorts members by UTF-16 code units (§3.2.3)", () => {
    const input = JSON.parse('{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}');
    expect(canonicalize(input)).toBe('{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}');
  });

  it.each([
    ["0000000000000000", "0"],
    ["8000000000000000", "0"],
    ["0000000000000001", "5e-324"],
    ["8000000000000001", "-5e-324"],
    ["7fefffffffffffff", "1.7976931348623157e+308"],
    ["ffefffffffffffff", "-1.7976931348623157e+308"],
    ["4340000000000000", "9007199254740992"],
    ["c340000000000000", "-9007199254740992"],
    ["4430000000000000", "295147905179352830000"],
    ["44b52d02c7e14af5", "9.999999999999997e+22"],
    ["44b52d02c7e14af6", "1e+23"],
    ["44b52d02c7e14af7", "1.0000000000000001e+23"],
    ["444b1ae4d6e2ef4f", "999999999999999900000"],
    ["444b1ae4d6e2ef50", "1e+21"],
    ["444b1ae4d6e2ef51", "1.0000000000000001e+21"],
    ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
    ["3eb0c6f7a0b5ed8d", "0.000001"],
    ["41b3de4355555553", "333333333.3333332"],
    ["41b3de4355555554", "333333333.33333325"],
    ["41b3de4355555555", "333333333.3333333"],
    ["41b3de4355555556", "333333333.3333334"],
    ["41b3de4355555557", "333333333.33333343"],
    ["becbf647612f3696", "-0.0000033333333333333333"],
    ["43143ff3c1cb0959", "1424953923781206.2"]
  ])("serializes IEEE 754 %s as %s (Appendix B)", (hex, expected) => {
    expect(canonicalize(fromHex(hex))).toBe(expected);
  });

  it("rejects NaN, Infinity, lone surrogates and non-JSON values", () => {
    expect(() => canonicalize(Number.NaN)).toThrow(JcsError);
    expect(() => canonicalize(Number.POSITIVE_INFINITY)).toThrow(JcsError);
    expect(() => canonicalize("\ud800")).toThrow(JcsError);
    expect(() => canonicalize({ "\udc00": 1 })).toThrow(JcsError);
    expect(() => canonicalize([undefined])).toThrow(JcsError);
    expect(() => canonicalize(new Date(0))).toThrow(JcsError);
    expect(() => canonicalize(1n)).toThrow(JcsError);
  });

  it("drops undefined members, keeps nesting and escapes controls in lower-case hex", () => {
    expect(canonicalize({ b: [1, { d: true, c: null }], a: undefined, "\u001f": "\u0007" })).toBe('{"\\u001f":"\\u0007","b":[1,{"c":null,"d":true}]}');
  });
});

describe("strict JSON reader", () => {
  it("parses what JSON.parse parses", () => {
    const text = '{"a":[1,-2,0,"x\\u00e9\\n"],"b":{"c":null,"d":true,"e":false},"f":1.5e3}';
    expect(parseStrictJson(text)).toEqual(JSON.parse(text));
  });

  it("rejects duplicate member names, including duplicate alg", () => {
    expect(() => parseStrictJson('{"alg":"ES256","alg":"none"}')).toThrow(DuplicateMemberError);
    expect(() => parseStrictJson('{"a":{"b":1,"b":2}}')).toThrow(DuplicateMemberError);
  });

  it("with integersOnly, rejects fractions, exponents and unsafe integers", () => {
    expect(() => parseStrictJson('{"amount_minor":4780.8}', { integersOnly: true })).toThrow(NonIntegerNumberError);
    expect(() => parseStrictJson('{"amount_minor":478080.0}', { integersOnly: true })).toThrow(NonIntegerNumberError);
    expect(() => parseStrictJson('{"amount_minor":4.7808e5}', { integersOnly: true })).toThrow(NonIntegerNumberError);
    expect(() => parseStrictJson("[9007199254740993]", { integersOnly: true })).toThrow(NonIntegerNumberError);
    expect(parseStrictJson('{"amount_minor":478080}', { integersOnly: true })).toEqual({ amount_minor: 478080 });
  });

  it("rejects trailing data, bad tokens and deep nesting; keeps __proto__ as data", () => {
    expect(() => parseStrictJson('{"a":1} x')).toThrow(SyntaxError);
    expect(() => parseStrictJson("[01]")).toThrow(SyntaxError);
    expect(() => parseStrictJson("[".repeat(40) + "]".repeat(40))).toThrow(SyntaxError);
    const value = parseStrictJson('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("base64url and SHA-256", () => {
  it("round-trips and rejects padding, other alphabets and non-canonical encodings", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(b64uDecode(b64uEncode(bytes))).toEqual(bytes);
    expect(() => b64uDecode("AA==")).toThrow();
    expect(() => b64uDecode("A+/B")).toThrow();
    expect(() => b64uDecode("AB")).toThrow(); // trailing bits not zero: "AA" is the canonical form
    expect(() => b64uDecode("A")).toThrow();
  });

  it("matches the contracts fixture checkout_hash convention", async () => {
    expect(await sha256B64u("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });
});
