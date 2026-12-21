/**
 * Catalogue lookup and price rules. Integer minor units only; every rounding is explicit
 * (half up, on whole minor units). Prices come only from the catalogue, never from a caller.
 * All catalogue data is synthetic (see configs.ts).
 */
import type { RequisitionItem, VolumeRule } from "@spendwrit/contracts";
import type { CatalogueItem, SupplierConfig } from "./configs.js";

const BP = 10_000;

/** amount × (10000 ± bp) / 10000, rounded half up, as a safe integer. */
export function applyBasisPoints(amountMinor: number, deltaBp: number): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RangeError("amount must be non-negative integer minor units");
  if (!Number.isSafeInteger(deltaBp) || deltaBp <= -BP) throw new RangeError("basis points out of range");
  const scaled = BigInt(amountMinor) * BigInt(BP + deltaBp);
  const result = (scaled + BigInt(BP / 2)) / BigInt(BP);
  const n = Number(result);
  if (!Number.isSafeInteger(n)) throw new RangeError("price overflow");
  return n;
}

/** The best published volume rule for a quantity (largest discount whose minimum is met). */
export function volumeRuleFor(rules: readonly VolumeRule[], quantity: number): VolumeRule | undefined {
  let best: VolumeRule | undefined;
  for (const rule of rules) if (quantity >= rule.min_quantity && (!best || rule.discount_bp > best.discount_bp)) best = rule;
  return best;
}

/**
 * Checkout unit price: list price with the best published volume rule applied. The quote shows
 * the list price and publishes the rules; the buyer's one deterministic counter-offer invokes the
 * rule, and the checkout honours it (contracts golden: 24900 → 23904 at 20 units, 4%).
 */
export function checkoutUnitPrice(config: SupplierConfig, item: CatalogueItem, quantity: number): number {
  const rule = volumeRuleFor(config.volume_rules, quantity);
  return rule ? applyBasisPoints(item.unit_amount_minor, -rule.discount_bp) : item.unit_amount_minor;
}

export function findSku(config: SupplierConfig, sku: unknown): CatalogueItem | undefined {
  return typeof sku === "string" ? config.catalogue.find((item) => item.sku === sku) : undefined;
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(text);
}

/**
 * Deterministic match of a requisition line to one catalogue item. An explicit `sku` wins if
 * the supplier stocks it. Otherwise an item is a candidate when a keyword appears in the
 * description; candidates rank by how many requirements their attributes or title meet, then by
 * lower list price, then by SKU. No match → undefined (the line is not quoted).
 */
export function matchItem(config: SupplierConfig, line: Pick<RequisitionItem, "description" | "requirements" | "sku">): CatalogueItem | undefined {
  if (line.sku !== undefined) return findSku(config, line.sku);
  const description = line.description.toLowerCase();
  const requirements = line.requirements.map((r) => r.toLowerCase());
  let best: { item: CatalogueItem; score: number } | undefined;
  for (const item of config.catalogue) {
    if (!item.keywords.some((k) => hasWord(description, k))) continue;
    const haystack = [item.title, ...item.attributes].map((s) => s.toLowerCase());
    const score = requirements.filter((req) => haystack.some((h) => h.includes(req))).length;
    if (!best || score > best.score || (score === best.score && (item.unit_amount_minor < best.item.unit_amount_minor || (item.unit_amount_minor === best.item.unit_amount_minor && item.sku < best.item.sku)))) {
      best = { item, score };
    }
  }
  return best?.item;
}

/** Public, read-only catalogue view (storefront Q&A source). Labelled synthetic. */
export function publicCatalogue(config: SupplierConfig) {
  return {
    supplier: config.supplier,
    currency: config.currency,
    items: config.catalogue.map((item) => ({ sku: item.sku, title: item.title, attributes: item.attributes, unit_amount: { amount_minor: item.unit_amount_minor, currency: config.currency } })),
    volume_rules: config.volume_rules,
    lead_time_days: config.lead_time_days,
    notice: "Synthetic catalogue for the SpendWrit sandbox. Not a real supplier; no real money.",
    synthetic: true as const
  };
}
