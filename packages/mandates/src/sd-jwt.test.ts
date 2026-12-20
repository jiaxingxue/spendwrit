import { beforeAll, describe, expect, it } from "vitest";
import { makeKey, type TestKey } from "../test/helpers.js";
import { b64uEncodeText } from "./encoding.js";
import { signEs256 } from "./jws.js";
import { makeDisclosure, resolveDisclosures, verifySdJwt } from "./sd-jwt.js";
import { parseStrictJson } from "./strict-json.js";

const payload = (json: string) => parseStrictJson(json, { integersOnly: true }) as Record<string, unknown>;

describe("SD-JWT claim names that reach Object.prototype", () => {
  let issuer: TestKey;
  beforeAll(async () => {
    issuer = await makeKey("issuer-proto-test");
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects a signed top-level claim named %s", async (name) => {
    await expect(resolveDisclosures(payload(`{"_sd_alg":"sha-256",${JSON.stringify(name)}:{"polluted":1}}`), [])).rejects.toThrow(/not allowed/);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects a nested claim named %s", async (name) => {
    await expect(resolveDisclosures(payload(`{"_sd_alg":"sha-256","spendwrit":{${JSON.stringify(name)}:1}}`), [])).rejects.toThrow(/not allowed/);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects a disclosure named %s", async (name) => {
    const disclosure = await makeDisclosure(name, { polluted: 1 });
    await expect(resolveDisclosures({ _sd_alg: "sha-256", _sd: [disclosure.digest] }, [disclosure.encoded])).rejects.toThrow(/not allowed/);
  });

  it("rejects an issuer-signed __proto__ claim end to end with MANDATE_SIGNATURE_INVALID", async () => {
    const header = b64uEncodeText(JSON.stringify({ alg: "ES256", kid: issuer.kid, typ: "dc+sd-jwt" }));
    const body = b64uEncodeText('{"__proto__":{"admin":true},"_sd_alg":"sha-256","iss":"https://spendwrit-buyer.pages.dev"}');
    const jwt = `${header}.${body}.${await signEs256(issuer.privateKey, `${header}.${body}`)}`;
    await expect(verifySdJwt(`${jwt}~`, { issuerJwks: { keys: [issuer.publicJwk] }, requireKeyBinding: false })).rejects.toMatchObject({ reason_code: "MANDATE_SIGNATURE_INVALID" });
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it("resolves into a null-prototype object with every claim as an own property", async () => {
    const disclosure = await makeDisclosure("spendwrit", { nonce: "n" });
    const resolved = await resolveDisclosures({ _sd_alg: "sha-256", _sd: [disclosure.digest], iss: "https://a.example" }, [disclosure.encoded]);
    expect(Object.getPrototypeOf(resolved)).toBeNull();
    expect(Object.keys(resolved).sort()).toEqual(["_sd_alg", "iss", "spendwrit"]);
  });
});
