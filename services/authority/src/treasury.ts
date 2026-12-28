/**
 * Asking the Treasury's own server where its file is. It sends every reader on to its storage, at an
 * address that holds for an hour.
 *
 * fetch() can't do this from a deployed Worker: Cloudflare gets no secure connection to that server
 * (error 525, or no answer at all; tried on a preview, 28 Dec 2026). A TLS socket does, with the same
 * check of the server's certificate. So this one short request is written by hand. The storage
 * itself answers fetch() as usual.
 */
const MAX_HEAD_BYTES = 16_384;

export interface SocketLike {
  opened: Promise<unknown>;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}
export type Connect = (address: { hostname: string; port: number }, options: { secureTransport: "on" }) => SocketLike;

/** The runtime's own connect(). By a name in a variable, so that bundlers for tests don't look for the module. */
async function runtimeConnect(): Promise<Connect> {
  const name = "cloudflare:sockets";
  return ((await import(name)) as { connect: Connect }).connect;
}

/** GET `url`, and give back the status and headers only. Its body is not read. */
export async function headOverTls(url: string, headers: Record<string, string>, signal: AbortSignal, connect?: Connect): Promise<Response> {
  const { hostname, pathname, search } = new URL(url);
  const socket = (connect ?? (await runtimeConnect()))({ hostname, port: 443 }, { secureTransport: "on" });
  // Closing it is what ends a read that waits.
  let stop: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop);
  });
  const run = async (): Promise<Response> => {
    const writer = socket.writable.getWriter();
    const lines = [`GET ${pathname}${search} HTTP/1.1`, `Host: ${hostname}`, ...Object.entries(headers).map(([n, v]) => `${n}: ${v}`), "Connection: close", "", ""];
    await writer.write(new TextEncoder().encode(lines.join("\r\n")));
    const reader = socket.readable.getReader();
    const decoder = new TextDecoder("latin1");
    let text = "";
    while (!text.includes("\r\n\r\n")) {
      const { done, value } = await reader.read();
      if (done || text.length > MAX_HEAD_BYTES) throw new Error("not an HTTP answer");
      text += decoder.decode(value, { stream: true });
    }
    const [first, ...rest] = text.slice(0, text.indexOf("\r\n\r\n")).split("\r\n");
    const status = Number(/^HTTP\/1\.[01] ([2-5]\d\d)(?: |$)/.exec(first!)?.[1]);
    if (!status) throw new Error("not an HTTP answer");
    const found = new Headers();
    for (const line of rest) {
      const colon = line.indexOf(":");
      if (colon > 0) found.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    return new Response(null, { status, headers: found });
  };
  try {
    const answer = run();
    // Whichever ends second must not end as an unhandled rejection.
    answer.catch(() => undefined);
    stopped.catch(() => undefined);
    socket.opened.catch(() => undefined);
    return await Promise.race([answer, stopped]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
    // Not awaited: closing waits for the connection to open, which it may never do.
    socket.close().catch(() => undefined);
  }
}
