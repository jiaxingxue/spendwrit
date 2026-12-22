/**
 * Stripe Issuing test helpers over HTTP, and an in-memory mock for tests and preview.
 * The key is a restricted test key (STRIPE_SIM_ACQUIRER_KEY, Issuing test helpers only). The client
 * refuses to exist without a test key (rk_test_ or sk_test_), and never logs or returns it.
 */
import { STRIPE_API_VERSION, type StripeTestHelpers, type TestHelperAuthorizationParams, type TestHelperResult } from "./authorize.js";

export function isStripeTestKey(key: string | undefined): key is string {
  return typeof key === "string" && /^(rk|sk)_test_[A-Za-z0-9]{8,}$/.test(key);
}

export class KeyRefused extends Error {
  constructor() {
    super("sim-acquirer: STRIPE_SIM_ACQUIRER_KEY must be a Stripe test key (rk_test_ or sk_test_); refusing to run");
  }
}

function formEncode(params: TestHelperAuthorizationParams): string {
  const pairs: [string, string | number][] = [
    ["card", params.card],
    ["amount", params.amount],
    ["currency", params.currency],
    ["authorization_method", params.authorization_method],
    ...Object.entries(params.merchant_data).map(([k, v]) => [`merchant_data[${k}]`, v] as [string, string])
  ];
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
}

export class HttpStripeTestHelpers implements StripeTestHelpers {
  private readonly key: string;

  constructor(
    key: string | undefined,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
    /** Stripe holds the call open while it asks the authority's webhook (up to 2 s). */
    private readonly timeoutMs = 8000
  ) {
    if (!isStripeTestKey(key)) throw new KeyRefused();
    this.key = key;
  }

  async createAuthorization(params: TestHelperAuthorizationParams, idempotencyKey: string): Promise<TestHelperResult> {
    const response = await this.fetcher("https://api.stripe.com/v1/test_helpers/issuing/authorizations", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.key}`,
        "content-type": "application/x-www-form-urlencoded",
        "stripe-version": STRIPE_API_VERSION,
        "idempotency-key": idempotencyKey
      },
      body: formEncode(params),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    const body = (await response.json().catch(() => null)) as { id?: unknown; approved?: unknown; livemode?: unknown; card?: unknown; error?: { code?: unknown } } | null;
    if (!response.ok) {
      throw new Error(`stripe answered ${response.status}${typeof body?.error?.code === "string" ? ` (${body.error.code})` : ""}`);
    }
    if (body?.livemode !== false) throw new Error("stripe answered with a live-mode object");
    const card = typeof body.card === "string" ? body.card : (body.card as { id?: unknown } | null)?.id;
    if (card !== params.card) throw new Error("stripe answered for a different card");
    return { id: String(body.id), approved: body.approved as boolean };
  }
}

/**
 * SYNTHETIC stand-in for Stripe. By default it answers what the real flow answers for a well-formed
 * charge (approved); `answer` lets tests return a decline or fail. Records every call. Same
 * idempotency key → same authorization, like Stripe.
 */
export class MockStripeTestHelpers implements StripeTestHelpers {
  readonly calls: { params: TestHelperAuthorizationParams; idempotencyKey: string }[] = [];
  private readonly byKey = new Map<string, TestHelperResult>();

  constructor(private readonly answer: (params: TestHelperAuthorizationParams, n: number) => TestHelperResult | Promise<TestHelperResult> = (_p, n) => ({ id: `iauth_SYNTHETIC_sim_${String(n).padStart(4, "0")}`, approved: true })) {}

  async createAuthorization(params: TestHelperAuthorizationParams, idempotencyKey: string): Promise<TestHelperResult> {
    this.calls.push({ params: structuredClone(params), idempotencyKey });
    const seen = this.byKey.get(idempotencyKey);
    if (seen) return seen;
    const result = await this.answer(params, this.byKey.size + 1);
    this.byKey.set(idempotencyKey, result);
    return result;
  }
}
