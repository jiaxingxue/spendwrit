/**
 * ISO 18245 MCC → Stripe Issuing category name (docs.stripe.com/issuing/categories), for the
 * categories SpendWrit's synthetic suppliers and office purchases use. An MCC not listed here gets
 * no category lock on the card (the webhook still checks the merchant byte for byte).
 */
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
