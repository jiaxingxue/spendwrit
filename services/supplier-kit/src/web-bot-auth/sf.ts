/**
 * The small part of HTTP Structured Fields (RFC 9651, which obsoletes RFC 8941) that RFC 9421
 * and Web Bot Auth need: Dictionaries whose members are Items or Inner Lists with Parameters.
 * Bare items: Integer, String, Token, Byte Sequence, Boolean. Decimals, Dates and Display
 * Strings are refused (none of the headers read here uses them). Strict: any syntax error
 * throws SfError, so a caller treats the whole header as malformed.
 */
export type BareItem = number | string | boolean | Token | Uint8Array<ArrayBuffer>;
export type Params = [string, BareItem][];
export interface Item {
  value: BareItem;
  params: Params;
}
export interface InnerList {
  items: Item[];
  params: Params;
}
export type Member = Item | InnerList;
export type Dictionary = Map<string, Member>;

export class Token {
  constructor(readonly value: string) {}
}

export class SfError extends Error {}

export const isInnerList = (m: Member): m is InnerList => "items" in m;

const KEY_START = /[a-z*]/;
const KEY_CHAR = /[a-z0-9_\-.*]/;
const TOKEN_START = /[A-Za-z*]/;
const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z:/]/;
const B64 = /[A-Za-z0-9+/=]/;

class Parser {
  i = 0;
  constructor(readonly s: string) {}
  peek(): string {
    return this.s[this.i] ?? "";
  }
  eof(): boolean {
    return this.i >= this.s.length;
  }
  skipSp(): void {
    while (this.peek() === " ") this.i++;
  }
  skipOws(): void {
    while (this.peek() === " " || this.peek() === "\t") this.i++;
  }
  expect(ch: string): void {
    if (this.peek() !== ch) throw new SfError(`expected "${ch}" at ${this.i}`);
    this.i++;
  }

  key(): string {
    if (!KEY_START.test(this.peek())) throw new SfError(`bad key at ${this.i}`);
    const start = this.i;
    while (!this.eof() && KEY_CHAR.test(this.peek())) this.i++;
    return this.s.slice(start, this.i);
  }

  bareItem(): BareItem {
    const c = this.peek();
    if (c === '"') return this.string();
    if (c === ":") return this.bytes();
    if (c === "?") return this.boolean();
    if (c === "-" || /[0-9]/.test(c)) return this.integer();
    if (TOKEN_START.test(c)) return this.token();
    throw new SfError(`bad item at ${this.i}`);
  }

  string(): string {
    this.expect('"');
    let out = "";
    for (;;) {
      if (this.eof()) throw new SfError("unterminated string");
      const c = this.s[this.i++] as string;
      if (c === "\\") {
        const next = this.s[this.i++];
        if (next !== '"' && next !== "\\") throw new SfError("bad escape");
        out += next;
      } else if (c === '"') {
        return out;
      } else {
        const code = c.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) throw new SfError("non-ASCII in string");
        out += c;
      }
    }
  }

  bytes(): Uint8Array<ArrayBuffer> {
    this.expect(":");
    const start = this.i;
    while (!this.eof() && this.peek() !== ":") {
      if (!B64.test(this.peek())) throw new SfError("bad byte sequence");
      this.i++;
    }
    const b64 = this.s.slice(start, this.i);
    this.expect(":");
    try {
      const bin = atob(b64);
      return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    } catch {
      throw new SfError("bad base64");
    }
  }

  boolean(): boolean {
    this.expect("?");
    const c = this.s[this.i++];
    if (c === "1") return true;
    if (c === "0") return false;
    throw new SfError("bad boolean");
  }

  integer(): number {
    const m = /^-?[0-9]{1,15}/.exec(this.s.slice(this.i));
    if (!m) throw new SfError("bad integer");
    this.i += m[0].length;
    if (this.peek() === ".") throw new SfError("decimals are not accepted");
    return Number(m[0]);
  }

  token(): Token {
    const start = this.i;
    this.i++;
    while (!this.eof() && TOKEN_CHAR.test(this.peek())) this.i++;
    return new Token(this.s.slice(start, this.i));
  }

  params(): Params {
    const out: Params = [];
    while (this.peek() === ";") {
      this.i++;
      this.skipSp();
      const k = this.key();
      let v: BareItem = true;
      if (this.peek() === "=") {
        this.i++;
        v = this.bareItem();
      }
      const existing = out.findIndex(([name]) => name === k);
      if (existing >= 0) out.splice(existing, 1);
      out.push([k, v]);
    }
    return out;
  }

  member(): Member {
    if (this.peek() === "(") {
      this.i++;
      const items: Item[] = [];
      for (;;) {
        this.skipSp();
        if (this.peek() === ")") {
          this.i++;
          return { items, params: this.params() };
        }
        items.push({ value: this.bareItem(), params: this.params() });
        if (this.peek() !== " " && this.peek() !== ")") throw new SfError("bad inner list");
      }
    }
    return { value: this.bareItem(), params: this.params() };
  }
}

/** Parse a Dictionary field value. Duplicate keys: the last one wins (RFC 9651 §4.2.2). */
export function parseDictionary(input: string): Dictionary {
  const p = new Parser(input.trim());
  const out: Dictionary = new Map();
  if (p.eof()) return out;
  for (;;) {
    const k = p.key();
    let m: Member;
    if (p.peek() === "=") {
      p.i++;
      m = p.member();
    } else {
      m = { value: true, params: p.params() };
    }
    out.delete(k);
    out.set(k, m);
    p.skipOws();
    if (p.eof()) return out;
    p.expect(",");
    p.skipOws();
    if (p.eof()) throw new SfError("trailing comma");
  }
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

export function serializeBareItem(v: BareItem): string {
  if (typeof v === "string") {
    if (/[^\x20-\x7e]/.test(v)) throw new SfError("non-ASCII in string");
    return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || Math.abs(v) > 999_999_999_999_999) throw new SfError("bad integer");
    return String(v);
  }
  if (typeof v === "boolean") return v ? "?1" : "?0";
  if (v instanceof Token) return v.value;
  return `:${b64(v)}:`;
}

export function serializeParams(params: Params): string {
  return params.map(([k, v]) => (v === true ? `;${k}` : `;${k}=${serializeBareItem(v)}`)).join("");
}

export function serializeItem(item: Item): string {
  return serializeBareItem(item.value) + serializeParams(item.params);
}

export function serializeInnerList(list: InnerList): string {
  return `(${list.items.map(serializeItem).join(" ")})${serializeParams(list.params)}`;
}

export function serializeMember(m: Member): string {
  return isInnerList(m) ? serializeInnerList(m) : serializeItem(m);
}

export function serializeDictionary(dict: Dictionary): string {
  return [...dict].map(([k, m]) => (!isInnerList(m) && m.value === true ? `${k}${serializeParams(m.params)}` : `${k}=${serializeMember(m)}`)).join(", ");
}

export function param(params: Params, name: string): BareItem | undefined {
  return params.find(([k]) => k === name)?.[1];
}
