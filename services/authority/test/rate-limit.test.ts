/**
 * Rate limits (src/rate-limit.ts, wrangler.toml [[ratelimits]]): judges sharing one office address
 * keep working, one busy browser is stopped alone, and a refused call changes nothing. The limiters
 * here count exactly, with the numbers read from wrangler.toml. Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { base64url } from "../src/ids.js";
import { PersonaSwitch } from "../src/persona-switch.js";
import { addressKey, withinLimit, type RateLimiter } from "../src/rate-limit.js";
import { hmacSessionResolver } from "../src/session.js";
import { mcpHarness } from "../mcp/test/helpers.js";
import { harness, REQUESTER } from "./harness.js";

const BUYER = "https://spendwrit-buyer.pages.dev";
const OFFICE = "203.0.113.7";
const HOME = "198.51.100.20";
const PROPOSAL = { amount: { amount_minor: 240000, currency: "USD" }, category: "office_furniture" };

const TOML = readFileSync(join(import.meta.dirname, "../wrangler.toml"), "utf8");
/** Every [[ratelimits]] block of one environment ("" is production). */
function configured(env: "" | "env.preview.") {
  const pattern = new RegExp(`^\\[\\[${env.replaceAll(".", "\\.")}ratelimits\\]\\]\\nname = "(\\w+)"\\nnamespace_id = "(\\d+)"\\nsimple = \\{ limit = (\\d+), period = (\\d+) \\}$`, "gm");
  return [...TOML.matchAll(pattern)].map((m) => ({ name: m[1]!, id: m[2]!, limit: Number(m[3]), period: Number(m[4]) }));
}
const limitOf = (name: string) => configured("").find((l) => l.name === name)!.limit;

/** One minute of the binding, counted exactly. */
function limiter(limit: number): RateLimiter & { keys: Map<string, number> } {
  const keys = new Map<string, number>();
  return {
    keys,
    async limit({ key }) {
      const n = (keys.get(key) ?? 0) + 1;
      keys.set(key, n);
      return { success: n <= limit };
    }
  };
}

function sessionRig() {
  const h = harness();
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const nowSeconds = () => Math.floor(h.clock.now / 1000);
  const sessions = hmacSessionResolver(secret, nowSeconds);
  const sessionLimiter = limiter(limitOf("SESSION_LIMITER"));
  const ended: string[] = [];
  const app = createApp(h.service, sessions, null, new PersonaSwitch({ secret, buyerOrigin: BUYER, sessions, nowSeconds, limiter: sessionLimiter, endRun: async (_org, run) => void ended.push(run) }));
  async function post(path: string, body: unknown, address: string | null, cookie?: string, origin = BUYER) {
    const headers: Record<string, string> = { origin, "content-type": "application/json" };
    if (address) headers["cf-connecting-ip"] = address;
    if (cookie) headers.cookie = cookie;
    const res = await app.fetch(new Request(`${BUYER}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), () => {});
    return { status: res.status, headers: res.headers, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "", json: (await res.json()) as Record<string, unknown> };
  }
  return { post, ended, sessionLimiter };
}

describe("wrangler.toml", () => {
  it("binds the same three limiters in production and preview, each with its own counter", () => {
    const shape = (l: { name: string; limit: number; period: number }) => [l.name, l.limit, l.period];
    expect(configured("").map(shape)).toEqual([["MCP_RUN_LIMITER", 60, 60], ["MCP_ADDRESS_LIMITER", 600, 60], ["SESSION_LIMITER", 240, 60]]);
    expect(configured("env.preview.").map(shape)).toEqual(configured("").map(shape));
    const ids = [...configured(""), ...configured("env.preview.")].map((l) => l.id);
    expect(new Set(ids).size).toBe(6);
    expect(TOML.match(/ratelimits\]\]/g)).toHaveLength(6);
  });
});

describe("POST /api/session", () => {
  it("lets 60 judges behind one address open the site, switch persona five times and reset three times, all in one minute", async () => {
    const { post } = sessionRig();
    for (let judge = 0; judge < 60; judge++) {
      const first = await post("/api/session", { persona: "requester" }, OFFICE);
      expect(first.status, `judge ${judge}`).toBe(200);
      for (const persona of ["manager", "receiver", "owner", "solo-owner", "requester"]) {
        expect((await post("/api/session", { persona }, OFFICE, first.cookie)).status, `judge ${judge} ${persona}`).toBe(200);
      }
      for (let i = 0; i < 3; i++) expect((await post("/api/session/reset", {}, OFFICE, first.cookie)).status, `judge ${judge} reset`).toBe(200);
    }
  });

  it("stops one address starting sessions without limit: 429, no cookie, no reset, and other addresses carry on", async () => {
    const { post, ended } = sessionRig();
    const mine = await post("/api/session", { persona: "requester" }, OFFICE);
    for (let i = 1; i < limitOf("SESSION_LIMITER"); i++) expect((await post("/api/session", { persona: "requester" }, OFFICE)).status).toBe(200);
    const refused = await post("/api/session", { persona: "requester" }, OFFICE);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(refused.headers.get("content-type")).toBe("application/problem+json");
    expect(refused.cookie).toBe("");
    expect(refused.json).toMatchObject({ type: expect.stringMatching(/\/rate-limited$/), status: 429 });
    expect((await post("/api/session/reset", {}, OFFICE, mine.cookie)).status).toBe(429);
    expect(ended).toEqual([]);
    // A judge already in a run can still switch persona, and another address isn't affected.
    expect((await post("/api/session", { persona: "manager" }, OFFICE, mine.cookie)).status).toBe(200);
    expect((await post("/api/session", { persona: "requester" }, HOME)).status).toBe(200);
  });

  it("limits switching inside one run without touching anyone else, and a forged cookie counts by address", async () => {
    const { post, sessionLimiter } = sessionRig();
    const a = await post("/api/session", { persona: "requester" }, OFFICE);
    const b = await post("/api/session", { persona: "requester" }, OFFICE);
    for (let i = 0; i < limitOf("SESSION_LIMITER"); i++) expect((await post("/api/session", { persona: "manager" }, OFFICE, a.cookie)).status).toBe(200);
    expect((await post("/api/session", { persona: "manager" }, OFFICE, a.cookie)).status).toBe(429);
    expect((await post("/api/session", { persona: "manager" }, OFFICE, b.cookie)).status).toBe(200);
    const before = sessionLimiter.keys.get(`ip4:${OFFICE}`)!;
    await post("/api/session", { persona: "manager" }, OFFICE, `${a.cookie}x`);
    expect(sessionLimiter.keys.get(`ip4:${OFFICE}`)).toBe(before + 1);
  });

  it("doesn't count another site's refused request against the visitor", async () => {
    const { post, sessionLimiter } = sessionRig();
    expect((await post("/api/session", { persona: "requester" }, OFFICE, undefined, "https://evil.example")).status).toBe(400);
    expect(sessionLimiter.keys.size).toBe(0);
  });
});

describe("/mcp tools/call", () => {
  const rig = () => {
    const limits = { run: limiter(limitOf("MCP_RUN_LIMITER")), address: limiter(limitOf("MCP_ADDRESS_LIMITER")) };
    return { ...mcpHarness({ limits }), limits };
  };
  const judge = (n: number) => ({ persona: { ...REQUESTER, demo_run: `run_judge${n}` }, headers: { "cf-connecting-ip": OFFICE } });

  it("lets 60 judges behind one address each make 10 calls in one minute", async () => {
    const { call } = rig();
    for (let n = 0; n < 60; n++) {
      for (let i = 0; i < 10; i++) {
        const res = await call("check_purchase_authority", PROPOSAL, judge(n));
        expect(res.json?.result?.isError, `judge ${n} call ${i}`).toBeUndefined();
      }
    }
  });

  it("stops one busy run with a plain tool error, while its neighbour carries on", async () => {
    const { call, legacy, service } = rig();
    const read = vi.spyOn(service, "dryRunPolicy");
    for (let i = 0; i < 60; i++) expect((await call("check_purchase_authority", PROPOSAL, judge(1))).json?.result?.isError).toBeUndefined();
    const refused = await call("check_purchase_authority", PROPOSAL, judge(1));
    expect(refused.status).toBe(200);
    expect(refused.json?.result?.isError).toBe(true);
    expect(refused.json?.result?.content?.[0]?.text).toMatch(/wait a minute/);
    expect(read).toHaveBeenCalledTimes(60);
    expect((await call("check_purchase_authority", PROPOSAL, judge(2))).json?.result?.isError).toBeUndefined();
    // Listing the tools isn't limited: the site can still load.
    expect((await legacy("tools/list", {}, judge(1))).json?.result?.tools).toHaveLength(3);
  });

  it("bounds one address across many runs, and calls with no session at all", async () => {
    const { call, limits } = rig();
    for (let i = 0; i < 600; i++) await call("get_mandate", { mandate_id: "mdc_chairs_0001" }, { persona: null, headers: { "cf-connecting-ip": OFFICE } });
    expect(limits.run.keys.size).toBe(0);
    expect((await call("check_purchase_authority", PROPOSAL, judge(7))).json?.result?.content?.[0]?.text).toMatch(/wait a minute/);
    expect((await call("check_purchase_authority", PROPOSAL, { ...judge(7), headers: { "cf-connecting-ip": HOME } })).json?.result?.isError).toBeUndefined();
  });
});

describe("without a visitor address (the forwarder doesn't pass cf-connecting-ip)", () => {
  it("never lets one script lock everyone out: address limits are skipped, run limits still hold", async () => {
    const session = sessionRig();
    for (let i = 0; i <= limitOf("SESSION_LIMITER"); i++) expect((await session.post("/api/session", { persona: "requester" }, null)).status).toBe(200);
    expect(session.sessionLimiter.keys.size).toBe(0);

    const limits = { run: limiter(limitOf("MCP_RUN_LIMITER")), address: limiter(0) };
    const { call } = mcpHarness({ limits });
    const persona = { ...REQUESTER, demo_run: "run_judge1" };
    for (let i = 0; i < 60; i++) expect((await call("check_purchase_authority", PROPOSAL, { persona })).json?.result?.isError).toBeUndefined();
    expect((await call("check_purchase_authority", PROPOSAL, { persona })).json?.result?.isError).toBe(true);
  });
});

describe("limiter keys and failures", () => {
  const key = (address?: string) => addressKey(new Request(BUYER, address === undefined ? {} : { headers: { "cf-connecting-ip": address } }));

  it("counts IPv4 whole and IPv6 by /64, and has no key without a usable address", () => {
    expect(key("203.0.113.7")).toBe("ip4:203.0.113.7");
    const home = key("2001:db8:12:3400:aaaa:bbbb:cccc:dddd");
    expect(home).toBe("ip6:2001:db8:12:3400");
    expect(key("2001:0DB8:0012:3400::1")).toBe(home);
    expect(key("2001:db8:12:3401::1")).not.toBe(home);
    expect(key("2001:db8::1")).toBe("ip6:2001:db8:0:0");
    expect(key("::1")).toBe("ip6:0:0:0:0");
    expect(key("::ffff:203.0.113.7")).toBe("ip6:0:0:0:0");
    for (const bad of [undefined, "", "unknown", "1:2:3", "1::2::3", "2001:db8:1:2:3:4:5:6:7", "203.0.113.7, 198.51.100.1"]) expect(key(bad), String(bad)).toBeNull();
  });

  it("lets the call through when a limiter is missing or fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await withinLimit("SESSION_LIMITER", undefined, "k")).toBe(true);
    expect(await withinLimit("SESSION_LIMITER", { limit: async () => { throw new Error("down"); } }, "k")).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/SESSION_LIMITER failed/), "down");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/SESSION_LIMITER is not bound/));
    log.mockRestore();
  });
});
