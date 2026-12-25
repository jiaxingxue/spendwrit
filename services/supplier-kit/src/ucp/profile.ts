/**
 * UCP 2026-08-25 business profile at /.well-known/ucp and the `ucp` envelope of checkout
 * responses. Names follow the upstream tag v2026-08-25 (commit 87dd4b1): ucp.json
 * business_schema / response_checkout_schema, profile.json `keys`, the REST binding
 * (docs/specification/shopping/checkout/rest.md) and the AP2 Mandates extension
 * (docs/specification/payment/extensions/ap2-mandates.md). Our handler declaration is the
 * contracts' ucp-payment-handler.json `declaration`.
 */
import type { PublicJwk, UcpPaymentHandlerDeclaration } from "@spendwrit/contracts";
import { BUYER, type SupplierConfig } from "../configs.js";

export const UCP_VERSION = "2026-08-25" as const;
export const HANDLER_NAME = "com.spendwrit.issuing_card" as const;
export const CHECKOUT_CAPABILITY = "dev.ucp.shopping.checkout" as const;
export const AP2_CAPABILITY = "dev.ucp.common.payment.ap2_mandate" as const;
/** REST base path of the checkout service on the supplier origin. */
export const UCP_BASE_PATH = "/ucp/v1";

const UCP_DOCS = `https://ucp.dev/${UCP_VERSION}`;

/** `issuer`: the buyer whose mandates this deployment accepts. On a preview, the same PR's buyer. */
export function handlerDeclaration(config: SupplierConfig, issuer: string): UcpPaymentHandlerDeclaration {
  return {
    id: config.handler_id,
    version: UCP_VERSION,
    spec: BUYER.handler_spec,
    schema: "https://spendwrit.dev/contracts/v1/ucp-payment-handler.json",
    available_instruments: [{ type: "card" }],
    config: { acquirer: "spendwrit-sim-acquirer", authority_jwks_uri: `${issuer}/.well-known/jwks.json`, requires_ap2_mandate: true }
  };
}

function capabilities() {
  return {
    [CHECKOUT_CAPABILITY]: [{ version: UCP_VERSION, spec: `${UCP_DOCS}/specification/shopping/checkout`, schema: `${UCP_DOCS}/schemas/shopping/checkout.json` }],
    [AP2_CAPABILITY]: [
      {
        version: UCP_VERSION,
        spec: `${UCP_DOCS}/specification/payment/extensions/ap2-mandates`,
        schema: `${UCP_DOCS}/schemas/common/payment_ap2_mandate.json`,
        extends: CHECKOUT_CAPABILITY,
        config: { vp_formats_supported: { "dc+sd-jwt": {} } }
      }
    ]
  };
}

/** The `ucp` member of every checkout response (response_checkout_schema needs payment_handlers). */
export function responseEnvelope(config: SupplierConfig, issuer: string) {
  return {
    version: UCP_VERSION,
    capabilities: { [CHECKOUT_CAPABILITY]: [{ version: UCP_VERSION }], [AP2_CAPABILITY]: [{ version: UCP_VERSION }] },
    payment_handlers: { [HANDLER_NAME]: [handlerDeclaration(config, issuer)] }
  };
}

/** /.well-known/ucp: services, capabilities (AP2 mandates always on), handlers and signing keys. */
export function businessProfile(config: SupplierConfig, keys: readonly PublicJwk[], issuer: string) {
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        "dev.ucp.shopping": [
          { version: UCP_VERSION, spec: `${UCP_DOCS}/specification/overview`, transport: "rest", schema: `${UCP_DOCS}/services/shopping/rest.openapi.json`, endpoint: `${config.supplier.origin}${UCP_BASE_PATH}` }
        ]
      },
      capabilities: capabilities(),
      payment_handlers: { [HANDLER_NAME]: [handlerDeclaration(config, issuer)] }
    },
    keys: [...keys]
  };
}
