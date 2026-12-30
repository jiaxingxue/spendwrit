/** The one request written by hand: the Treasury's server, which a deployed Worker's fetch() can't reach. */
import { describe, expect, it } from "vitest";
import { headOverTls, type Connect } from "../src/treasury.js";

function server(chunks: string[] | null, opens = true) {
  const seen = { sent: "", to: "", tls: "", closed: 0 };
  const connect: Connect = ({ hostname, port }, { secureTransport }) => {
    seen.to = `${hostname}:${port}`;
    seen.tls = secureTransport;
    return {
      opened: opens ? Promise.resolve() : new Promise(() => undefined),
      readable: new ReadableStream({ start(c) { if (chunks) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } } }),
      writable: new WritableStream({ write(b) { seen.sent += new TextDecoder().decode(b); } }),
      close: () => (seen.closed++, opens ? Promise.resolve() : new Promise(() => undefined))
    };
  };
  return { seen, connect };
}
const ask = (connect: Connect, signal = AbortSignal.timeout(1000)) => headOverTls("https://treasury.example/api/SDN.CSV?x=1", { "user-agent": "test/1" }, signal, connect);

describe("asking over a TLS socket", () => {
  it("sends one plain request and reads the status and headers, however they arrive", async () => {
    const { seen, connect } = server(["HTTP/1.1 302 Fo", "und\r\nLocation: https://storage.example/a?b=c:d\r\nSet-Cookie: a\r\n\r", "\nbody"]);
    const response = await ask(connect);
    expect([response.status, response.headers.get("location")]).toEqual([302, "https://storage.example/a?b=c:d"]);
    expect(seen).toEqual({ sent: "GET /api/SDN.CSV?x=1 HTTP/1.1\r\nHost: treasury.example\r\nuser-agent: test/1\r\nConnection: close\r\n\r\n", to: "treasury.example:443", tls: "on", closed: 1 });
  });

  it.each([
    ["an answer that isn't HTTP", ["SSH-2.0-x\r\n\r\n"]],
    ["a connection that ends early", ["HTTP/1.1 302 Found\r\nLoc"]],
    ["headers without end", Array.from({ length: 40 }, () => "x".repeat(1000))]
  ])("refuses %s", async (_, chunks) => {
    const { seen, connect } = server(chunks);
    await expect(ask(connect)).rejects.toThrow("not an HTTP answer");
    expect(seen.closed).toBe(1);
  });

  it.each([["answers", true], ["even opens the connection", false]])("stops waiting for a server that never %s", async (_, opens) => {
    const { seen, connect } = server(null, opens);
    await expect(ask(connect, AbortSignal.timeout(20))).rejects.toThrow(/timeout/);
    expect(seen.closed).toBe(1);
  });
});
