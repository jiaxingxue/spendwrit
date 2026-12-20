/**
 * Money: integer minor units + ISO 4217 currency (schemas/money.json). Floats are invalid.
 * CURRENCY_EXPONENTS is the minor-unit table (data, kept identical to the schema's enums and
 * catalogue/currency-exponents.json by a test): USD 2, JPY 0, KWD 3.
 */
export const CURRENCY_EXPONENTS = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  AED: 2, AUD: 2, BRL: 2, CAD: 2, CHF: 2, CNY: 2, CZK: 2, DKK: 2, EUR: 2, GBP: 2, HKD: 2, HUF: 2, IDR: 2, ILS: 2, INR: 2, MXN: 2, MYR: 2, NOK: 2, NZD: 2, PHP: 2, PLN: 2, RON: 2, SAR: 2, SEK: 2, SGD: 2, THB: 2, TRY: 2, TWD: 2, USD: 2, ZAR: 2,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4
} as const;

export type CurrencyCode = keyof typeof CURRENCY_EXPONENTS;
export type CurrencyExponent = (typeof CURRENCY_EXPONENTS)[CurrencyCode];

/** Integer count of minor units (e.g. 600000 USD = $6,000.00; 12000 JPY = ¥12,000). */
export type MinorUnits = number;

export interface Money {
  amount_minor: MinorUnits;
  currency: CurrencyCode;
  /** Optional echo of the exponent; must equal CURRENCY_EXPONENTS[currency]. */
  exponent?: CurrencyExponent;
}
