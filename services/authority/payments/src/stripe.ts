/**
 * The slice of the Stripe Issuing API the authority uses (create a card with spending controls,
 * freeze a card), behind a small interface so tests and preview run on a mock and never call Stripe.
 *
 * Sandbox only: the HTTP client refuses any key that is not a Stripe test key (sk_test_ / rk_test_),
 * and never logs or echoes the key. Requests are form-encoded, as the Stripe API expects, and pin
 * STRIPE_API_VERSION.
 */
import type { CurrencyCode } from "@spendwrit/contracts";

/** Stripe API version pinned for requests and for the real-time authorization response header. */
export const STRIPE_API_VERSION = "2026-12-16.endive";

/** Currencies Stripe Issuing cards can be issued in (and whose Stripe "smallest unit" equals ISO minor units). */
export const ISSUING_CURRENCIES: ReadonlySet<CurrencyCode> = new Set<CurrencyCode>(["USD", "EUR", "GBP"]);

export function isStripeTestKey(key: string | undefined): key is string {
  return typeof key === "string" && /^(sk|rk)_test_[A-Za-z0-9]{8,}$/.test(key);
}

export type SpendingLimitInterval = "per_authorization" | "all_time";

export interface CreateCardParams {
  cardholder: string;
  currency: Lowercase<CurrencyCode>;
  type: "virtual";
  status: "active";
  spending_controls: {
    spending_limits: { amount: number; interval: SpendingLimitInterval }[];
    allowed_categories?: string[];
    allowed_merchant_countries?: string[];
  };
  /**
   * Stripe-side single use: the card cancels itself after one payment (issuing/controls/
   * lifecycle-controls). Standard "Issuing for your business" programs (reseller, on-demand and
   * fulfillment) may only create single-use cards (issuing/for-your-business, Limits).
   */
  lifecycle_controls: { cancel_after: { payment_count: 1 } };
  metadata: Record<string, string>;
}

export interface IssuingCard {
  id: string;
  status: "active" | "inactive" | "canceled";
}

export interface StripeIssuingClient {
  /** POST /v1/issuing/cards. idempotencyKey makes a retry return the same card. */
  createCard(params: CreateCardParams, idempotencyKey: string): Promise<IssuingCard>;
  /** POST /v1/issuing/cards/{id} with status (inactive = frozen, declines with card_inactive). */
  setCardStatus(cardId: string, status: "inactive" | "canceled"): Promise<IssuingCard>;
}

export class StripeApiError extends Error {
  constructor(
    readonly status: number,
    readonly stripeCode: string | undefined
  ) {
    super(`stripe answered ${status}${stripeCode ? ` (${stripeCode})` : ""}`);
  }
}

/** Stripe's form encoding: nested objects as a[b][c]=v, arrays as a[0]=v. */
export function formEncode(value: Record<string, unknown>): string {
  const pairs: string[] = [];
  const walk = (prefix: string, v: unknown): void => {
    if (v === undefined) return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(`${prefix}[${i}]`, item));
    } else if (v !== null && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) walk(prefix ? `${prefix}[${k}]` : k, child);
    } else {
      pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(v))}`);
    }
  };
  walk("", value);
  return pairs.join("&");
}

const CARD_ID = /^ic_[A-Za-z0-9_]{6,64}$/;

function readCard(body: unknown): IssuingCard {
  const b = body as { id?: unknown; status?: unknown; livemode?: unknown };
  if (typeof b?.id !== "string" || !CARD_ID.test(b.id) || (b.status !== "active" && b.status !== "inactive" && b.status !== "canceled")) {
    throw new StripeApiError(502, "unreadable_card");
  }
  if (b.livemode !== false) {
    // Sandbox only: a live-mode object is never accepted.
    throw new StripeApiError(502, "livemode_object");
  }
  return { id: b.id, status: b.status };
}

export class HttpStripeIssuingClient implements StripeIssuingClient {
  private readonly key: string;

  constructor(
    key: string | undefined,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
    private readonly timeoutMs = 4000
  ) {
    if (!isStripeTestKey(key)) {
      throw new Error("payments: STRIPE_SECRET_KEY must be a Stripe test key (sk_test_ or rk_test_); refusing to run");
    }
    this.key = key;
  }

  private async post(path: string, form: Record<string, unknown>, idempotencyKey?: string): Promise<unknown> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.key}`,
      "content-type": "application/x-www-form-urlencoded",
      "stripe-version": STRIPE_API_VERSION
    };
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const response = await this.fetcher(`https://api.stripe.com${path}`, { method: "POST", headers, body: formEncode(form), signal: AbortSignal.timeout(this.timeoutMs) });
    const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
    if (!response.ok) {
      throw new StripeApiError(response.status, body?.error?.code);
    }
    return body;
  }

  async createCard(params: CreateCardParams, idempotencyKey: string): Promise<IssuingCard> {
    return readCard(await this.post("/v1/issuing/cards", params as unknown as Record<string, unknown>, idempotencyKey));
  }

  async setCardStatus(cardId: string, status: "inactive" | "canceled"): Promise<IssuingCard> {
    if (!CARD_ID.test(cardId)) throw new StripeApiError(400, "bad_card_id");
    return readCard(await this.post(`/v1/issuing/cards/${cardId}`, { status }));
  }
}

/**
 * In-memory Stripe Issuing for tests and preview (SYNTHETIC cards only). Records every call; an
 * optional fault makes the next calls fail or hang, to test decline-by-default and the kill switch.
 */
export class MockStripeIssuingClient implements StripeIssuingClient {
  readonly cards = new Map<string, { params: CreateCardParams; status: IssuingCard["status"] }>();
  readonly calls: { op: "createCard" | "setCardStatus"; args: unknown[] }[] = [];
  private readonly byKey = new Map<string, string>();
  private n = 0;
  fault: "none" | "error" | "hang" = "none";

  private async maybeFail(): Promise<void> {
    if (this.fault === "error") throw new StripeApiError(500, "mock_fault");
    if (this.fault === "hang") await new Promise(() => undefined);
  }

  async createCard(params: CreateCardParams, idempotencyKey: string): Promise<IssuingCard> {
    this.calls.push({ op: "createCard", args: [structuredClone(params), idempotencyKey] });
    await this.maybeFail();
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return { id: existing, status: this.cards.get(existing)!.status };
    this.n += 1;
    const id = `ic_SYNTHETIC_mock_${String(this.n).padStart(4, "0")}`;
    this.cards.set(id, { params: structuredClone(params), status: params.status });
    this.byKey.set(idempotencyKey, id);
    return { id, status: params.status };
  }

  async setCardStatus(cardId: string, status: "inactive" | "canceled"): Promise<IssuingCard> {
    this.calls.push({ op: "setCardStatus", args: [cardId, status] });
    await this.maybeFail();
    const card = this.cards.get(cardId);
    if (card) card.status = status;
    return { id: cardId, status };
  }
}
