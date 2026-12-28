/** TEMPORARY, previews only: which way can a Worker reach the Treasury? Fixed addresses, no input. Removed before review. */
const UA = "sanctions-list-reader/1.0";
const PATH = "/api/PublicationPreview/exports/SDN.CSV";
const HOST = "sanctionslistservice.ofac.treas.gov";

async function timed(name: string, run: () => Promise<string>) {
  const from = Date.now();
  const result = await Promise.race([run().catch((e: unknown) => `error: ${(e as Error).message}`), new Promise<string>((r) => setTimeout(() => r("nothing in 12 s"), 12_000))]);
  return { name, ms: Date.now() - from, result: result.slice(0, 160) };
}
const get = (url: string) => async () => {
  const r = await fetch(url, { redirect: "manual", cache: "no-store", headers: { "user-agent": UA } } as RequestInit);
  await r.body?.cancel();
  const to = r.headers.get("location");
  return `${r.status}${to ? ` to ${new URL(to).hostname}` : ""}`;
};
const socket = (secureTransport: "on" | "starttls", port: number) => async () => {
  const module = "cloudflare:sockets";
  const { connect } = (await import(module)) as { connect: (a: object, o: object) => { opened: Promise<unknown>; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): Promise<void> } };
  const s = connect({ hostname: HOST, port }, { secureTransport });
  await s.opened;
  if (secureTransport !== "on") return "TCP open";
  const w = s.writable.getWriter();
  await w.write(new TextEncoder().encode(`GET ${PATH} HTTP/1.1\r\nHost: ${HOST}\r\nUser-Agent: ${UA}\r\nConnection: close\r\n\r\n`));
  const { value } = await s.readable.getReader().read();
  return new TextDecoder().decode(value).split("\r\n")[0]!;
};

export async function probe(request: Request): Promise<Response> {
  const results = await Promise.all([
    timed("fetch sanctionslistservice 1", get(`https://${HOST}${PATH}`)),
    timed("fetch sanctionslistservice 2", get(`https://${HOST}${PATH}`)),
    timed("fetch www.treasury.gov", get("https://www.treasury.gov/ofac/downloads/sdn.csv")),
    timed("fetch storage", get("https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/")),
    timed("socket TLS", socket("on", 443)),
    timed("socket TCP", socket("starttls", 443))
  ]);
  return Response.json({ colo: (request as { cf?: { colo?: string } }).cf?.colo ?? null, results });
}
