/**
 * @spendwrit/mandates — WS2. Closed mandates (UCP 2026-08-25 AP2 `ap2.checkout_mandate`), open
 * RAR mandates, JCS checkout hashing and the NonceLedger Durable Object. WebCrypto only: runs on
 * Cloudflare Workers and Node 22. See README.md.
 */
export { canonicalize, JcsError } from "./jcs.js";
export { b64uDecode, b64uEncode, sha256B64u } from "./encoding.js";
export { parseStrictJson, DuplicateMemberError, NonIntegerNumberError } from "./strict-json.js";
export { PINNED_ALG, FORBIDDEN_HEADER_MEMBERS, exportPublicJwk, generateEs256KeyPair, type Jwks } from "./jws.js";
export { CURRENCY_EXPONENTS, checkMoney, compareAmounts, exponentOf } from "./money.js";
export {
  checkoutHash,
  checkoutJwtFromCheckout,
  checkoutSigningPayload,
  signCheckout,
  summarizeSignedCheckout,
  verifyCheckoutJwt,
  verifyMerchantAuthorization,
  type SignedCheckoutSummary,
  type SignedLine
} from "./checkout.js";
export {
  AP2_CHECKOUT_MANDATE_VCT,
  CLOSED_MANDATE_DISCLOSED,
  CLOSED_MANDATE_MAX_LIFETIME_SECONDS,
  issueClosedMandate,
  presentClosedMandate,
  verifyClosedMandate,
  verifyCompleteRequest,
  type IssueClosedMandateInput,
  type IssuedClosedMandate,
  type VerifiedClosedMandate,
  type VerifyClosedMandateContext
} from "./closed.js";
export {
  OPEN_MANDATE_DISCLOSED,
  OPEN_MANDATE_MAX_LIFETIME_SECONDS,
  OPEN_MANDATE_VCT,
  PURCHASE_MANDATE_RAR_TYPE,
  checkOpenMandatePurchase,
  checkPurchaseMandateRar,
  issueOpenMandate,
  presentOpenMandate,
  verifyOpenMandate,
  type EnvelopeCheck,
  type IssueOpenMandateInput,
  type IssuedOpenMandate,
  type OpenMandatePurchase,
  type VerifiedOpenMandate,
  type VerifyOpenMandateContext
} from "./open.js";
export {
  DEFAULT_RETENTION_SECONDS,
  InMemoryNonceStore,
  NonceLedger,
  NonceLedgerClient,
  SqlNonceStore,
  type ConsumeInput,
  type ConsumeResult,
  type DurableObjectStateLike,
  type DurableObjectStubLike,
  type NonceLedgerPort,
  type SqlStorageLike
} from "./nonce-ledger.js";
export { KB_JWT_TYP, SD_ALG, SD_JWT_TYP } from "./sd-jwt.js";
export type { MandateReasonCode, Rejection, Result } from "./result.js";
