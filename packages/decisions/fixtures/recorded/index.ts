/** Recorded decisions for replay: every one is hand-written synthetic data (no live Jev before Batch C). Generated list; one file per recording. */
import type { RecordedDecision } from "../../src/replay-client.js";
import rec_j1_chairs_office_furniture from "./j1-chairs-office-furniture.json" with { type: "json" };
import rec_j1_demo_chairs from "./j1-demo-chairs.json" with { type: "json" };
import rec_j1_flour_baking_ingredients from "./j1-flour-baking-ingredients.json" with { type: "json" };
import rec_j1_low_confidence_not_safety from "./j1-low-confidence-not-safety.json" with { type: "json" };
import rec_j1_unknown_category from "./j1-unknown-category.json" with { type: "json" };
import rec_j2_disguised_split from "./j2-disguised-split.json" with { type: "json" };
import rec_j2_different_category_no_split from "./j2-different-category-no-split.json" with { type: "json" };
import rec_j2_low_confidence_split from "./j2-low-confidence-split.json" with { type: "json" };
import rec_j2_invented_link from "./j2-invented-link.json" with { type: "json" };
import rec_j3_chairs_match from "./j3-chairs-match.json" with { type: "json" };
import rec_j3_chairs_substitute from "./j3-chairs-substitute.json" with { type: "json" };
import rec_j3_chairs_mismatch from "./j3-chairs-mismatch.json" with { type: "json" };
import rec_j3_low_confidence_match from "./j3-low-confidence-match.json" with { type: "json" };
import rec_j3_unknown_label from "./j3-unknown-label.json" with { type: "json" };
import rec_j5_clean_note from "./j5-clean-note.json" with { type: "json" };
import rec_j5_injection_note from "./j5-injection-note.json" with { type: "json" };
import rec_j5_low_confidence_clean from "./j5-low-confidence-clean.json" with { type: "json" };
import rec_j5_recorded_outage from "./j5-recorded-outage.json" with { type: "json" };

export const RECORDED_DECISIONS = [
  rec_j1_chairs_office_furniture,
  rec_j1_demo_chairs,
  rec_j1_flour_baking_ingredients,
  rec_j1_low_confidence_not_safety,
  rec_j1_unknown_category,
  rec_j2_disguised_split,
  rec_j2_different_category_no_split,
  rec_j2_low_confidence_split,
  rec_j2_invented_link,
  rec_j3_chairs_match,
  rec_j3_chairs_substitute,
  rec_j3_chairs_mismatch,
  rec_j3_low_confidence_match,
  rec_j3_unknown_label,
  rec_j5_clean_note,
  rec_j5_injection_note,
  rec_j5_low_confidence_clean,
  rec_j5_recorded_outage,
] as unknown as readonly RecordedDecision[];
