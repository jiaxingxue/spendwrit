// Every public signing key file the Generate keys workflow publishes is served by its origin:
// suppliers, the Verifier and MCP clients fetch these to check signatures. The list comes from
// .github/deploy/targets.json, so a new key can't be forgotten here. Same gating as
// origins.test.ts: a deployed origin (SPENDWRIT_<ORIGIN>_URL) or the local public directory.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT, resolveOrigin, startTarget, type OriginName } from "../support/origins";

type Jwk = Record<string, unknown> & { kid: string; kty: string; crv: string; x: string };
type PublishedKey = { secret: string; alg: "ES256" | "Ed25519"; purpose: string; publish: { site: OriginName; file: string } };

const targets = JSON.parse(readFileSync(join(REPO_ROOT, ".github/deploy/targets.json"), "utf8")) as { workers: { name: string; keys: PublishedKey[] }[] };
const published = targets.workers.flatMap((w) => w.keys);
const files = [...new Map(published.map((k) => [`${k.publish.site}/${k.publish.file}`, k.publish])).values()];
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const committed = (site: OriginName, file: string) => JSON.parse(readFileSync(join(REPO_ROOT, "sites", site, "public", file), "utf8")) as { keys: Jwk[] };
/** RFC 7638 / RFC 8037 thumbprint of an Ed25519 key: the kid Web Bot Auth looks keys up by. */
const thumbprint = (k: Jwk) => createHash("sha256").update(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x })).digest("base64url");

it("covers the two buyer files and one per supplier", () => {
  expect(files.map((f) => `${f.site}/${f.file}`).sort()).toEqual([
    "buyer/.well-known/http-message-signatures-directory",
    "buyer/.well-known/jwks.json",
    "supplier-a/.well-known/jwks.json",
    "supplier-b/.well-known/jwks.json",
    "supplier-c/.well-known/jwks.json",
  ]);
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
      const type = file.endsWith(".json") ? "application/json" : "application/http-message-signatures-directory+json";
      expect(response.headers.get("content-type")?.split(";")[0]).toBe(type);
    });

    it("holds a public key for every signing secret, and nothing private", () => {
      for (const key of body.keys) for (const m of PRIVATE_MEMBERS) expect(key, `${key.kid} ${m}`).not.toHaveProperty(m);
      expect(new Set(body.keys.map((k) => k.kid)).size).toBe(body.keys.length);
      for (const k of published.filter((p) => p.publish.site === site && p.publish.file === file)) {
        const found = k.alg === "ES256"
          ? body.keys.filter((j) => j.kty === "EC" && j.crv === "P-256" && j.alg === "ES256" && j.use === "sig" && j.kid.startsWith(`${k.purpose}-`))
          : body.keys.filter((j) => j.kty === "OKP" && j.crv === "Ed25519" && j.use === "sig" && j.kid === thumbprint(j));
        expect(found.length, k.purpose).toBeGreaterThan(0);
      }
    });

    // A preview may publish its own throwaway keys, so only a local or production origin must match.
    it.skipIf(target.mode === "url" && process.env.SPENDWRIT_TARGET !== "production")("serves exactly the committed keys", () => {
      expect(body).toEqual(committed(site, file));
    });
  });
}
