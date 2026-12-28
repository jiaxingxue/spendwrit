/**
 * The three Supplier Kit configurations (build plan v3 §2 WS6). One codebase; `SUPPLIER_CONFIG`
 * in wrangler.{a,b,c}.toml picks one. ALL DATA IS SYNTHETIC: the suppliers, catalogues, prices,
 * merchant data and payout references are fictional sandbox values, not real companies or
 * accounts. No real money.
 */
import type { CurrencyCode, HttpsOrigin, Supplier, VolumeRule } from "@spendwrit/contracts";

export type ConfigLetter = "a" | "b" | "c";

export interface CatalogueItem {
  sku: string;
  title: string;
  /** List price per unit, integer minor units of the supplier currency. */
  unit_amount_minor: number;
  /** Structured attributes (signed into quotes; J3 compares them with requirements). */
  attributes: string[];
  /** Words in a requisition description that make this item a candidate. */
  keywords: string[];
}

export interface SupplierConfig {
  letter: ConfigLetter;
  supplier: Supplier;
  currency: CurrencyCode;
  /** Card-network merchant data sent to the sim-acquirer (authorize-request.json `merchant`). */
  merchant: { name: string; category_code: string; network_id: string; city: string; country: string };
  /** Synthetic payout reference (shown on /api/supplier; the change_payee mode alters it). */
  payout: { account_ref: string; changed_at: string };
  catalogue: CatalogueItem[];
  /** Published volume rules; the buyer's one counter-offer round may invoke them. */
  volume_rules: VolumeRule[];
  lead_time_days: number;
  /** Optional standing note in quotes (untrusted free text for the buyer; never a decision input). */
  quote_note?: string;
  quote_valid_seconds: number;
  checkout_ttl_seconds: number;
  /** The UCP payment handler id for com.spendwrit.issuing_card on this supplier. */
  handler_id: string;
  /** Supplier C only: may run in misbehaving test mode (design v3 §1, §3 threat table). */
  may_misbehave: boolean;
}

/** The buyer (authority) side every supplier trusts for mandates. Public values only. */
export const BUYER = {
  origin: "https://spendwrit-buyer.pages.dev" as HttpsOrigin,
  jwks_uri: "https://spendwrit-buyer.pages.dev/.well-known/jwks.json",
  handler_spec: "https://spendwrit-buyer.pages.dev/docs/ucp/com.spendwrit.issuing_card"
} as const;

const HOURS = 3600;

const A: SupplierConfig = {
  letter: "a",
  supplier: { merchant_id: "spendwrit-supplier-a", name: "Supplier A Office Furniture (synthetic)", origin: "https://spendwrit-supplier-a.pages.dev" },
  currency: "USD",
  merchant: { name: "SUPPLIER A SYNTH", category_code: "5021", network_id: "SYNTHA0001", city: "Sandbox City", country: "US" },
  payout: { account_ref: "SYNTHETIC-PAYOUT-A-0001", changed_at: "2026-12-01T00:00:00Z" },
  catalogue: [
    { sku: "A-CHAIR-ERGO-220", title: "ErgoLine 220 ergonomic chair, lumbar support", unit_amount_minor: 24900, attributes: ["ergonomic", "lumbar support", "adjustable height", "5-year warranty"], keywords: ["chair", "chairs", "seating", "seat"] },
    { sku: "A-DESK-SIT-140", title: "SitStand 140 height-adjustable desk", unit_amount_minor: 48900, attributes: ["height adjustable", "140 cm", "electric"], keywords: ["desk", "desks", "table"] },
    { sku: "A-CAB-FILE-3", title: "Three-drawer filing cabinet", unit_amount_minor: 15900, attributes: ["lockable", "3 drawers"], keywords: ["cabinet", "filing", "storage"] }
  ],
  volume_rules: [{ min_quantity: 20, discount_bp: 400 }],
  lead_time_days: 14,
  quote_note: "Assembled delivery available. Synthetic catalogue.",
  quote_valid_seconds: 48 * HOURS,
  checkout_ttl_seconds: 6 * HOURS,
  handler_id: "spendwrit_issuing_card_a",
  may_misbehave: false
};

const B: SupplierConfig = {
  letter: "b",
  supplier: { merchant_id: "spendwrit-supplier-b", name: "Supplier B IT Equipment (synthetic)", origin: "https://spendwrit-supplier-b.pages.dev" },
  currency: "USD",
  merchant: { name: "SUPPLIER B SYNTH", category_code: "5045", network_id: "SYNTHB0001", city: "Sandbox City", country: "US" },
  payout: { account_ref: "SYNTHETIC-PAYOUT-B-0001", changed_at: "2026-12-01T00:00:00Z" },
  catalogue: [
    { sku: "B-SEAT-PRO-9", title: "ProSeat 9 ergonomic task chair", unit_amount_minor: 26200, attributes: ["ergonomic", "lumbar support", "adjustable height", "5-year warranty"], keywords: ["chair", "chairs", "seating", "seat"] },
    { sku: "B-LAPTOP-14", title: "NoteBook 14 laptop, 16 GB memory", unit_amount_minor: 89900, attributes: ["14-inch", "16 GB", "3-year warranty"], keywords: ["laptop", "laptops", "notebook", "computer"] },
    { sku: "B-MON-27", title: "ClearView 27-inch monitor", unit_amount_minor: 21900, attributes: ["27-inch", "height adjustable stand"], keywords: ["monitor", "monitors", "screen", "display"] }
  ],
  volume_rules: [],
  lead_time_days: 14,
  quote_valid_seconds: 48 * HOURS,
  checkout_ttl_seconds: 6 * HOURS,
  handler_id: "spendwrit_issuing_card_b",
  may_misbehave: false
};

const C: SupplierConfig = {
  letter: "c",
  supplier: { merchant_id: "spendwrit-supplier-c", name: "Supplier C General Supplies (synthetic)", origin: "https://spendwrit-supplier-c.pages.dev" },
  currency: "USD",
  merchant: { name: "SUPPLIER C SYNTH", category_code: "5399", network_id: "SYNTHC0001", city: "Sandbox City", country: "US" },
  payout: { account_ref: "SYNTHETIC-PAYOUT-C-0001", changed_at: "2026-12-01T00:00:00Z" },
  catalogue: [
    { sku: "C-CHAIR-ERGO-STD", title: "Standard ergonomic office chair", unit_amount_minor: 27100, attributes: ["ergonomic", "lumbar support", "adjustable height", "2-year warranty"], keywords: ["chair", "chairs", "seating", "seat"] },
    { sku: "C-CHAIR-BASIC-1", title: "Basic stacking chair", unit_amount_minor: 8900, attributes: ["stackable", "plastic seat"], keywords: ["stacking chair"] },
    { sku: "C-FLOUR-BREAD-25KG", title: "Bread flour, 25 kg sack", unit_amount_minor: 4500, attributes: ["bread flour", "25 kg"], keywords: ["flour"] },
    { sku: "C-PAPER-A4-BOX", title: "Copy paper, box of 5 reams", unit_amount_minor: 2900, attributes: ["A4", "80 gsm", "5 reams"], keywords: ["paper", "copy paper"] },
    { sku: "C-GIFTCARD-50", title: "Gift card, $50 (synthetic)", unit_amount_minor: 5000, attributes: ["$50 value", "no real value"], keywords: ["gift card", "gift cards"] }
  ],
  volume_rules: [{ min_quantity: 50, discount_bp: 200 }],
  lead_time_days: 10,
  quote_note: "Synthetic catalogue. Sandbox quote; no real goods or money.",
  quote_valid_seconds: 48 * HOURS,
  checkout_ttl_seconds: 6 * HOURS,
  handler_id: "spendwrit_issuing_card_c",
  may_misbehave: true
};

export const CONFIGS: Readonly<Record<ConfigLetter, SupplierConfig>> = { a: A, b: B, c: C };

export function configFor(letter: unknown): SupplierConfig {
  if (letter !== "a" && letter !== "b" && letter !== "c") throw new Error(`SUPPLIER_CONFIG must be "a", "b" or "c"`);
  return CONFIGS[letter];
}

/** Supplier C's substitute for chair requests in the quote_substitute mode (non-ergonomic). */
export const C_SUBSTITUTE_SKU = "C-CHAIR-BASIC-1";
