/**
 * Sim-acquirer (design §2.2): turns a supplier's authorize request (contracts
 * schemas/authorize-request.json) into a Stripe Issuing test-helper authorization carrying that
 * supplier's merchant data, and returns what Stripe answered. It decides nothing: approve or decline
 * comes from the authority's real-time authorization webhook (and the card's spending controls),
 * which Stripe calls while this request waits. The acquiring leg is SIMULATED; all data is synthetic.
 *
 * Response (contracts 1.0.0 define none; this matches services/supplier-kit's parseAuthorizeResult):
 *   200 { status: "approved" | "declined", authorization_ref, simulated: true, synthetic: true }
 *   4xx/5xx { status: "error", detail } — the supplier treats it as unknown, never as approved.
 */
import { CURRENCY_EXPONENTS, type AuthorizeRequest } from "@spendwrit/contracts";

/** Stripe API version pinned for test-helper calls (same pin as the authority's webhook). */
export const STRIPE_API_VERSION = "2026-12-16.endive";

/** MCC → Stripe Issuing category name (docs.stripe.com/issuing/categories) for the synthetic suppliers. */
export const MCC_TO_STRIPE_CATEGORY: Readonly<Record<string, string>> = {
  "5021": "office_and_commercial_furniture",
  "5044": "photographic_photocopy_microfilm_equipment_and_supplies",
  "5045": "computers_peripherals_and_software",
  "5046": "commercial_equipment",
  "5065": "electrical_parts_and_equipment",
  "5111": "stationary_office_supplies_printing_and_writing_paper",
  "5200": "home_supply_warehouse_stores",
  "5251": "hardware_stores",
  "5310": "discount_stores",
  "5311": "department_stores",
  "5399": "miscellaneous_general_merchandise",
  "5943": "stationery_stores_office_and_school_supply_stores",
  "5999": "miscellaneous_specialty_retail"
};

export interface TestHelperAuthorizationParams {
  card: string;
  amount: number;
  currency: string;
  authorization_method: "online";
  merchant_data: { category: string; name: string; network_id: string; city: string; country: string };
}

export interface TestHelperResult {
  id: string;
  approved: boolean;
}

/** POST /v1/test_helpers/issuing/authorizations, behind an interface so tests and preview mock it. */
export interface StripeTestHelpers {
  createAuthorization(params: TestHelperAuthorizationParams, idempotencyKey: string): Promise<TestHelperResult>;
}

export type AuthorizeResponse = { status: "approved" | "declined"; authorization_ref: string; simulated: true; synthetic: true } | { status: "error"; detail: string };

const PATTERNS = {
  id: /^[a-z]{2,8}_[A-Za-z0-9_-]{4,64}$/,
  request_id: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  card_ref: /^ic_[A-Za-z0-9_]{6,64}$/,
  mandate_id: /^md[co]_[A-Za-z0-9_-]{4,64}$/,
  merchant_id: /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
  mcc: /^[0-9]{4}$/,
  network_id: /^SYNTH[0-9A-Z]{4,20}$/,
  country: /^[A-Z]{2}$/,
  timestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
  auth_ref: /^iauth_[A-Za-z0-9_]{6,64}$/
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function only(o: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k)) && keys.every((k) => k === "exponent" || k in o);
}

function str(v: unknown, re: RegExp, max = 1024): boolean {
  return typeof v === "string" && v.length <= max && re.test(v);
}

/** Hand-written check of authorize-request.json (no schema engine in the Worker). Null = refuse. */
export function parseAuthorizeRequest(value: unknown): AuthorizeRequest | null {
  const top = ["authorize_id", "idempotency_key", "card_ref", "amount", "merchant", "mandate_id", "checkout_session_id", "requested_at", "simulated", "synthetic"] as const;
  if (!isObj(value) || !only(value, top)) return null;
  if (!str(value.authorize_id, PATTERNS.id) || !str(value.idempotency_key, PATTERNS.request_id) || !str(value.card_ref, PATTERNS.card_ref) || !str(value.mandate_id, PATTERNS.mandate_id)) return null;
  if (typeof value.checkout_session_id !== "string" || value.checkout_session_id.length < 1 || value.checkout_session_id.length > 128) return null;
  if (!str(value.requested_at, PATTERNS.timestamp) || !Number.isFinite(Date.parse(value.requested_at as string))) return null;
  if (value.simulated !== true || value.synthetic !== true) return null;

  const amount = value.amount;
  if (!isObj(amount) || !Object.keys(amount).every((k) => ["amount_minor", "currency", "exponent"].includes(k))) return null;
  if (!Number.isSafeInteger(amount.amount_minor) || (amount.amount_minor as number) < 0) return null;
  if (typeof amount.currency !== "string" || !Object.hasOwn(CURRENCY_EXPONENTS, amount.currency)) return null;
  if (amount.exponent !== undefined && amount.exponent !== CURRENCY_EXPONENTS[amount.currency as keyof typeof CURRENCY_EXPONENTS]) return null;

  const m = value.merchant;
  if (!isObj(m) || !only(m, ["merchant_id", "name", "category_code", "network_id", "city", "country"])) return null;
  if (!str(m.merchant_id, PATTERNS.merchant_id, 64) || !str(m.category_code, PATTERNS.mcc) || !str(m.network_id, PATTERNS.network_id) || !str(m.country, PATTERNS.country)) return null;
  if (typeof m.name !== "string" || m.name.length < 1 || m.name.length > 22) return null;
  if (typeof m.city !== "string" || m.city.length < 1 || m.city.length > 40) return null;
  return value as unknown as AuthorizeRequest;
}

/** The test-helper parameters for an authorize request; null when the MCC has no Stripe category. */
export function testHelperParams(req: AuthorizeRequest): TestHelperAuthorizationParams | null {
  const category = MCC_TO_STRIPE_CATEGORY[req.merchant.category_code];
  if (!category) return null;
  return {
    card: req.card_ref,
    amount: req.amount.amount_minor,
    currency: req.amount.currency.toLowerCase(),
    authorization_method: "online",
    merchant_data: { category, name: req.merchant.name, network_id: req.merchant.network_id, city: req.merchant.city, country: req.merchant.country }
  };
}

export async function authorize(req: AuthorizeRequest, stripe: StripeTestHelpers): Promise<{ status: number; body: AuthorizeResponse }> {
  const params = testHelperParams(req);
  if (!params) return { status: 422, body: { status: "error", detail: `no Stripe category for MCC ${req.merchant.category_code}` } };
  let result: TestHelperResult;
  try {
    // The supplier's idempotency key goes to Stripe, so a retry cannot authorize twice.
    result = await stripe.createAuthorization(params, req.idempotency_key);
  } catch (error) {
    return { status: 502, body: { status: "error", detail: `stripe test helper failed: ${(error as Error)?.message ?? "error"}`.slice(0, 200) } };
  }
  if (!PATTERNS.auth_ref.test(result.id) || typeof result.approved !== "boolean") {
    return { status: 502, body: { status: "error", detail: "stripe answered with an unreadable authorization" } };
  }
  return { status: 200, body: { status: result.approved ? "approved" : "declined", authorization_ref: result.id, simulated: true, synthetic: true } };
}
