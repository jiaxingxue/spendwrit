/** Types for schemas/common.json. Patterns are enforced by the JSON Schemas, not by these aliases. */

export const CONTRACT_VERSION = "1.0.0" as const;
export type ContractVersion = typeof CONTRACT_VERSION;

/** Browser-generated UUID v4; also the Idempotency-Key of the write that created it. */
export type RequestId = string;
export type ReceiptId = `rcpt_${string}`;
/** Opaque server ID: lower-case prefix, underscore, base64url-safe characters. */
export type Id = string;
export type ActorId = `usr_${string}` | `svc_${string}` | `agt_${string}`;
export type Role = "requester" | "manager" | "receiver" | "owner" | "solo_owner" | "bookkeeper" | "system";
/** Exact, non-empty, ASCII-only merchant ID. */
export type MerchantId = string;
export type HttpsOrigin = `https://${string}`;
/** SHA-256 digest, base64url without padding (43 characters). */
export type Sha256B64u = string;
/** RFC 3339 UTC timestamp ending in Z. */
export type Timestamp = string;
/** YYYY-MM-DD. */
export type IsoDate = string;
/** NumericDate, integer seconds. */
export type UnixSeconds = number;
export type Kid = string;
export type CompactJws = string;
export type DetachedJws = string;
/** The only JWS algorithm SpendWrit accepts; verifiers pin it and reject jku, jwk, x5u, x5c and crit headers. */
export type JwsAlg = "ES256";
/** common.json#/$defs/es256_jws_header — decoded protected header of a SpendWrit JWS. */
export interface Es256JwsHeader {
  alg: JwsAlg;
  kid: Kid;
  typ?: string;
}
/** SD-JWT+KB serialization: issuer JWT ~ disclosures ~ KB-JWT. */
export type SdJwtKb = string;
/** common.json#/$defs/card_network: set by explicit configuration only, never as a fallback. */
export type CardNetwork = "stripe_issuing_sandbox" | "simulated";
/** common.json#/$defs/card_network_label: the fixed display text for each card network. */
export const CARD_NETWORK_LABELS = { stripe_issuing_sandbox: "Stripe Issuing sandbox", simulated: "Simulated card network" } as const satisfies Record<CardNetwork, string>;
export type CardNetworkLabel = (typeof CARD_NETWORK_LABELS)[CardNetwork];
/** Stripe Issuing card reference; never a PAN. */
export type CardRef = `ic_${string}`;
export type MandateId = `mdc_${string}` | `mdo_${string}`;
export type Nonce = string;
export type Sku = string;

export type Category = "office_furniture" | "it_equipment" | "general_supplies" | "baking_ingredients" | "packaging" | "services" | "other";

export interface Supplier {
  merchant_id: MerchantId;
  name: string;
  origin: HttpsOrigin;
}

export interface PublicJwk {
  kty: "EC" | "OKP";
  crv?: "P-256" | "Ed25519";
  x?: string;
  y?: string;
  alg?: "ES256" | "EdDSA" | "Ed25519";
  use?: "sig";
  kid?: Kid;
}

export interface VersionTuple {
  policy_version: string;
  model_version: string;
  runtime_version: string;
  contract_version: ContractVersion;
}

export interface Party {
  actor_id: ActorId;
  role: Role;
}
