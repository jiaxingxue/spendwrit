// Public key files (sites/shared/keys.ts): a PR's own preview reads them from its -preview Worker;
// everywhere else only the committed file is served, and never one with a preview or private key.
import { describe, expect, it, vi } from "vitest";
import { onRequest as buyerDirectory } from "../../buyer/functions/.well-known/http-message-signatures-directory";
import { onRequest as buyerJwks } from "../../buyer/functions/.well-known/jwks.json";
import { onRequest as supplierA } from "../../supplier-a/functions/.well-known/jwks.json";
import { onRequest as supplierB } from "../../supplier-b/functions/.well-known/jwks.json";
import { onRequest as supplierC } from "../../supplier-c/functions/.well-known/jwks.json";
import { DIRECTORY_TYPE, JWKS_TYPE, isPreviewOf, keyFileProblem } from "../keys";

const KEY = { kty: "EC", crv: "P-256", x: "x", y: "y", kid: "buyer-receipt-test" };
const DOC = `{ "keys": [${JSON.stringify(KEY)}] }\n`;
const FILES = [
  ["buyer", "AUTHORITY", "/.well-known/jwks.json", buyerJwks, JWKS_TYPE],
  ["buyer", "AUTHORITY", "/.well-known/http-message-signatures-directory", buyerDirectory, DIRECTORY_TYPE],
  ["supplier-a", "SUPPLIER_KIT", "/.well-known/jwks.json", supplierA, JWKS_TYPE],
  ["supplier-b", "SUPPLIER_KIT", "/.well-known/jwks.json", supplierB, JWKS_TYPE],
  ["supplier-c", "SUPPLIER_KIT", "/.well-known/jwks.json", supplierC, JWKS_TYPE],
] as const;
type Handler = (c: unknown) => Promise<Response>;
const run = (handler: unknown, url: string, x: { binding?: string; file?: Response; init?: RequestInit } = {}) => {
  const worker = vi.fn<(r: Request) => Promise<Response>>(async () => new Response('{"keys":[{"kid":"preview-buyer-receipt-x"}]}', { headers: { "content-type": "application/x-from-worker", "access-control-allow-origin": "*" } }));
  const next = vi.fn<(input?: Request) => Promise<Response>>(async () => x.file ?? new Response(DOC));
  return { worker, next, answer: (handler as Handler)({ request: new Request(url, x.init), env: x.binding ? { [x.binding]: { fetch: worker } } : {}, next }) };
};

describe.each(FILES)("%s %s %s", (site, binding, path, handler, type) => {
  const preview = `https://pr-16.spendwrit-pv-${site}.pages.dev${path}`;
  const production = `https://spendwrit-${site}.pages.dev${path}`;

  it("on that PR's preview: the Worker's answer, unchanged, with no cookie or credential sent", async () => {
    const r = run(handler, preview, { binding, init: { headers: { cookie: "s=1", authorization: "Bearer sk-test", accept: "application/json" } } });
    const res = await r.answer;
    expect(res.headers.get("content-type")).toBe("application/x-from-worker");
    expect(r.next).not.toHaveBeenCalled();
    const sent = r.worker.mock.calls[0]![0];
    expect(sent.url).toBe(preview);
    expect([...sent.headers.keys()]).toEqual(["accept"]);
  });

  it("on a preview without its binding: 503, never the committed production file", async () => {
    const r = run(handler, preview);
    expect((await r.answer).status).toBe(503);
    expect(r.next).not.toHaveBeenCalled();
  });

  it("in production: the committed file's exact bytes with the right media type, never the Worker", async () => {
    const r = run(handler, production, { binding });
    const res = await r.answer;
    expect(await res.text()).toBe(DOC);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.worker).not.toHaveBeenCalled();
  });

  it("in production: a HEAD or conditional request still checks the whole file, so neither looks like a missing one", async () => {
    for (const init of [{ method: "HEAD" }, { headers: { "if-none-match": '"abc"' } }]) {
      const r = run(handler, production, { binding, init });
      expect((await r.answer).status).toBe(200);
      const asked = r.next.mock.calls[0]![0]!;
      expect([asked.method, asked.url, [...asked.headers]]).toEqual(["GET", production, []]);
    }
  });

  it("in production with no usable file: a 503 that says so, and no key", async () => {
    for (const file of [new Response("<html>", { status: 404 }), new Response("<html>"), new Response('{"keys":[]}'), new Response(JSON.stringify({ keys: [{ ...KEY, kid: "preview-buyer-receipt-ab" }] })), new Response(JSON.stringify({ keys: [{ ...KEY, d: "private" }] }))]) {
      const r = run(handler, production, { binding, file });
      const res = await r.answer;
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(await res.text()).not.toMatch(/"keys"|private"/);
      expect(r.worker).not.toHaveBeenCalled();
    }
  });

  it("answers reads only", async () => {
    expect((await run(handler, production, { binding, init: { method: "POST", body: "{}" } }).answer).status).toBe(405);
  });
});

describe("which hosts are a preview", () => {
  it("only the exact pr-<N> alias of that site's own preview project over https", () => {
    expect(isPreviewOf("https://pr-16.spendwrit-pv-buyer.pages.dev/x", "buyer")).toBe(true);
    for (const url of [
      "https://spendwrit-buyer.pages.dev/", "https://pr-16.spendwrit-buyer.pages.dev/", "https://spendwrit-pv-buyer.pages.dev/", "https://abc123.spendwrit-pv-buyer.pages.dev/",
      "https://pr-16.spendwrit-pv-verifier.pages.dev/", "https://pr-16.spendwrit-pv-buyer.pages.dev.evil.test/", "https://x.pr-16.spendwrit-pv-buyer.pages.dev/", "https://pr-0.spendwrit-pv-buyer.pages.dev/",
      "https://pr-16.spendwrit-pv-buyer.pages.dev:8443/", "http://pr-16.spendwrit-pv-buyer.pages.dev/", "http://localhost:8788/",
    ]) expect(isPreviewOf(url, "buyer"), url).toBe(false);
  });

  it("names what is wrong with a key file", () => {
    expect(keyFileProblem(DOC)).toBeNull();
    expect(keyFileProblem("null")).toMatch(/no keys/);
    expect(keyFileProblem('{"keys":["x"]}')).toMatch(/not a key/);
    expect(keyFileProblem('{"keys":[{"kid":"PREVIEW-buyer"}]}')).toMatch(/preview key/);
  });
});
