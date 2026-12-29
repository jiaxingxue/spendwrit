/**
 * A passkey device in memory, for tests and local runs: no browser, no network. It makes a real key,
 * registers it through the real API and signs real answers. Every field can be bent, to test refusals.
 */
import type { PasskeyStepUp } from "@spendwrit/contracts";
import { base64url } from "../src/ids.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));

export interface Bend {
  origin?: string;
  rp_id?: string;
  type?: string;
  challenge?: string;
  /** Default 0x05: the person was there and was checked. */
  flags?: number;
  sign_count?: number;
  crossOrigin?: boolean;
}

/** An r or s of 32 bytes as an ASN.1 DER integer. */
function derInteger(n: Uint8Array): number[] {
  let i = 0;
  while (i < n.length - 1 && n[i] === 0) i++;
  const body = [...n.subarray(i)];
  if (body[0]! & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
}

export class PasskeyDevice {
  readonly credential_id = base64url(crypto.getRandomValues(new Uint8Array(32)));
  private constructor(
    readonly origin: string,
    readonly alg: -7 | -257,
    private readonly keys: CryptoKeyPair
  ) {}

  static async make(origin = "https://spendwrit-buyer.pages.dev", alg: -7 | -257 = -7): Promise<PasskeyDevice> {
    const algorithm = alg === -7 ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
    return new PasskeyDevice(origin, alg, (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair);
  }

  async #parts(type: string, challenge: string, bend: Bend, credential: number[] = []) {
    const client = bytes(JSON.stringify({ type: bend.type ?? type, challenge: bend.challenge ?? challenge, origin: bend.origin ?? this.origin, crossOrigin: bend.crossOrigin ?? false }));
    const host = await sha256(bytes(bend.rp_id ?? new URL(this.origin).hostname));
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, bend.sign_count ?? 0);
    const data = Uint8Array.from([...host, (bend.flags ?? 0x05) | (credential.length ? 0x40 : 0), ...count, ...credential]);
    return { client, data };
  }

  /** Body of POST /api/passkeys. */
  async registration(asked: { challenge_id: string; challenge: string }, bend: Bend = {}) {
    const id = Buffer.from(this.credential_id, "base64url");
    // Device model (zeros), the ID's length, the ID. The COSE key that follows is not read by the server.
    const { client, data } = await this.#parts("webauthn.create", asked.challenge, bend, [...new Uint8Array(16), id.length >> 8, id.length & 255, ...id]);
    const public_key = base64url(new Uint8Array(await crypto.subtle.exportKey("spki", this.keys.publicKey)));
    return { challenge_id: asked.challenge_id, credential_id: this.credential_id, public_key, alg: this.alg, client_data_json: base64url(client), authenticator_data: base64url(data) };
  }

  /** `step_up` of an approval. */
  async answer(asked: { challenge_id: string; challenge: string }, bend: Bend = {}): Promise<PasskeyStepUp> {
    const { client, data } = await this.#parts("webauthn.get", asked.challenge, bend);
    const signed = Uint8Array.from([...data, ...(await sha256(client))]);
    let signature = new Uint8Array(await crypto.subtle.sign(this.alg === -7 ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", this.keys.privateKey, signed));
    if (this.alg === -7) {
      const body = [...derInteger(signature.subarray(0, 32)), ...derInteger(signature.subarray(32))];
      signature = Uint8Array.from([0x30, body.length, ...body]);
    }
    return { method: "webauthn_passkey", credential_id: this.credential_id, challenge_id: asked.challenge_id, assertion: { client_data_json: base64url(client), authenticator_data: base64url(data), signature: base64url(signature) } } as PasskeyStepUp;
  }
}
