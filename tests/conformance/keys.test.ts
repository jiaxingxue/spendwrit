// Every public signing key file the Generate keys workflow publishes is served by its origin:
// suppliers, the Verifier and MCP clients fetch these to check signatures. The list comes from
// .github/deploy/targets.json, so a new key can't be forgotten here. Same gating as
// origins.test.ts: a deployed origin (SPENDWRIT_<ORIGIN>_URL) or the local public directory.
import { createHash, createPublicKey, type JsonWebKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT, resolveOrigin, startTarget, type OriginName } from "../support/origins";

type Jwk = Record<string, unknown> & { kid: string; kty: string; crv: string; x: string };
type PublishedKey = { secret: string; alg: "ES256" | "Ed25519"; purpose: string; publish: { site: OriginName; file: string } };

const targets = JSON.parse(readFileSync(join(REPO_ROOT, ".github/deploy/targets.json"), "utf8")) as { workers: { name: string; keys: PublishedKey[] }[] };
const published = targets.workers.flatMap((w) => w.keys);
const files = [...new Map(published.map((k) => [`${k.publish.site}/${k.publish.file}`, k.publish])).values()];
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const committed = (site: OriginName, file: string) => JSON.parse(readFileSync(join(REPO_ROOT, "sites", site, "public", file), "utf8")) as { keys: Jwk[] };
/** RFC 7638 thumbprint: the whole kid of an Ed25519 key (Web Bot Auth), the last 8 characters of an ES256 one. */
const thumbprint = (k: Jwk) =>
  createHash("sha256").update(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x, ...(k.kty === "EC" ? { y: k.y } : {}) })).digest("base64url");
const isFor = (j: Jwk, k: PublishedKey) =>
  k.alg === "ES256"
    ? j.kty === "EC" && j.crv === "P-256" && j.alg === "ES256" && j.use === "sig" && j.kid.startsWith(`${k.purpose}-`)
    : j.kty === "OKP" && j.crv === "Ed25519" && j.use === "sig" && j.kid === thumbprint(j);

it("covers the two buyer files and one per supplier", () => {
  expect(files.map((f) => `${f.site}/${f.file}`).sort()).toEqual([
    "buyer/.well-known/http-message-signatures-directory",
    "buyer/.well-known/jwks.json",
    "supplier-a/.well-known/jwks.json",
    "supplier-b/.well-known/jwks.json",
    "supplier-c/.well-known/jwks.json",
  ]);
});

// Generate keys starts from main, which has no sites/, so its commit can hold only the newest key:
// copying that file over this one would drop the others.
it("asks for the buyer's mandate, receipt and approval keys in one file", () => {
  const purposes = published.filter((k) => k.publish.site === "buyer" && k.publish.file === ".well-known/jwks.json").map((k) => k.purpose);
  expect(purposes.sort()).toEqual(["buyer-approval", "buyer-mandate", "buyer-receipt"]);
});

for (const { site, file } of files) {
  const target = resolveOrigin(site);
  describe.skipIf(target.mode === "absent")(`${site} /${file} (${target.mode})`, () => {
    let response: Response;
    let body: { keys: Jwk[] };
    let close = async () => {};
    beforeAll(async () => {
      const t = await startTarget(target);
      close = t.close;
      response = await fetch(new URL(file, t.url), { redirect: "manual" });
      body = JSON.parse(await response.text()) as { keys: Jwk[] };
    });
    afterAll(() => close());

    it("is served at its exact URL, readable from any site", () => {
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      // The production sites send the JWK Set type (sites/shared/keys.ts); the local static server knows only .json.
      // Supplier previews forward to their Worker, which says application/json. The only deployed URLs CI checks are production.
      const jwks = target.mode === "url" ? "application/jwk-set+json" : "application/json";
      const type = file.endsWith(".json") ? jwks : "application/http-message-signatures-directory+json";
      expect(response.headers.get("content-type")?.split(";")[0]).toBe(type);
    });

    it("holds a public key for every signing secret, and nothing private", () => {
      const expected = published.filter((p) => p.publish.site === site && p.publish.file === file);
      for (const key of body.keys) {
        // Names only: a failure must never print a private value.
        expect(Object.keys(key).filter((m) => PRIVATE_MEMBERS.includes(m)), key.kid).toEqual([]);
        expect(() => createPublicKey({ key: key as JsonWebKey, format: "jwk" }), `${key.kid} is a valid public key`).not.toThrow();
        expect(expected.some((k) => isFor(key, k)), `${key.kid} belongs to a signing secret`).toBe(true);
      }
      expect(new Set(body.keys.map((k) => k.kid)).size).toBe(body.keys.length);
      for (const k of expected) expect(body.keys.filter((j) => isFor(j, k)).length, k.purpose).toBeGreaterThan(0);
    });

    // A preview may publish its own throwaway keys, so only a local or production origin must match.
    it.skipIf(target.mode === "url" && process.env.SPENDWRIT_TARGET !== "production")("serves exactly the committed keys", () => {
      for (const key of body.keys) expect(key.kid.endsWith(key.kty === "EC" ? `-${thumbprint(key).slice(0, 8)}` : thumbprint(key)), key.kid).toBe(true);
      // Compared as a boolean, so a private value served by mistake is never printed.
      expect(isDeepStrictEqual(body, committed(site, file)), "the served file equals the committed one").toBe(true);
    });
  });
}
