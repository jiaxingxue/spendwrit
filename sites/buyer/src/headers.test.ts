// public/_headers: Access-Control-Allow-Origin: * only on the public agent files (spec MVP
// Profile 0.3 §3.3, §3.4; design §3 Files row). Simulates Cloudflare Pages: every static
// asset starts with ACAO *, then each matching rule applies in file order, its "!" first.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { headersFor, parseHeaders } from "../../../tests/support/origins";

const rules = parseHeaders(readFileSync(resolve(import.meta.dirname, "../public/_headers"), "utf8"));
const acao = (pathname: string): string | undefined => {
  const out: Record<string, string> = { "access-control-allow-origin": "*" };
  for (const r of rules.filter((r) => r.re.test(pathname))) {
    for (const k of r.unset) delete out[k];
    for (const [k, v] of r.set) out[k] = v;
  }
  return out["access-control-allow-origin"];
};

describe("Buyer Desk _headers CORS", () => {
  it("sends Access-Control-Allow-Origin: * on the public agent files", () => {
    for (const p of ["/agent-manifest.json", "/spendwrit_buyer.network.json", "/links.json", "/.well-known/agent-card.json"]) {
      expect(acao(p), p).toBe("*");
    }
  });

  it("detaches it from HTML, styles, scripts, the runtime, actions, the bridge and unknown files", () => {
    for (const p of ["/", "/index.html", "/lab", "/styles.css", "/site.js", "/site-actions.js", "/runtime/engine.js",
      "/runtime/sandbox-worker.js", "/actions/dispatch.js", "/bridge/", "/bridge/index.html", "/new-file.txt"]) {
      expect(acao(p), p).toBeUndefined();
    }
  });
});

// Without public/404.html Cloudflare Pages answers every unknown GET path (say /llm/byok/...) with
// index.html, the scripted shell, and without its CSP (the CSP rules name / and /index.html only).
// With it, unknown paths get a plain 404 page with no script and its own strict CSP.
describe("Buyer Desk 404 page", () => {
  const page = readFileSync(resolve(import.meta.dirname, "../public/404.html"), "utf8");

  it("exists, loads no script and carries a strict CSP of its own", () => {
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/\son[a-z]+\s*=/i);
    const csp = page.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];
    expect(csp).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    expect(page).toMatch(/SANDBOX, no real money · Synthetic data/);
  });

  it("unknown paths get no CORS and the baseline hardening headers", () => {
    for (const p of ["/404.html", "/llm/byok/v1/chat/completions", "/no-such-page"]) {
      expect(acao(p), p).toBeUndefined();
      expect(headersFor(rules, p)["x-content-type-options"], p).toBe("nosniff");
    }
  });
});
