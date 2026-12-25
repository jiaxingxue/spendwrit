/** Server-assigned identifiers (contracts common.json `id` and `receipt_id` patterns). */
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type IdPrefix = "req" | "dec" | "qrq" | "awd" | "rcpt" | "whd" | "ksw" | "apc" | "chl" | "mdc";

export interface IdSource {
  next(prefix: IdPrefix): string;
}

/** 96 random bits, base64url: `req_3q2-7wEXAMPLEab`. */
export const randomIds: IdSource = {
  next(prefix) {
    return `${prefix}_${base64url(crypto.getRandomValues(new Uint8Array(12)))}`;
  }
};

export const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const ID_PATTERN = /^[a-z]{2,8}_[A-Za-z0-9_-]{4,64}$/;
export const ACTOR_ID_PATTERN = /^(usr|svc|agt)_[a-z0-9_]{2,48}$/;
export const MERCHANT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const SKU_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,47}$/;
export const KID_MAX = 128;

export { base64url };
