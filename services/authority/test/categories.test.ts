/** The fixed keyword categories. Synthetic descriptions only. */
import { describe, expect, it } from "vitest";
import type { Category } from "@spendwrit/contracts";
import { CATEGORY_KEYWORDS, CONTAINER_WORDS, isChair, keywordCategories, purchaseCategories } from "../src/categories.js";

describe("keywordCategories", () => {
  it.each([
    ["Ergonomic office chairs", ["office_furniture"]],
    ["ERGONOMIC CHAIR", ["office_furniture"]],
    ["Bar-stools for the café counter", ["office_furniture"]],
    ["Standing desks", ["office_furniture"]],
    ["Benches", ["office_furniture"]],
    ["Bookcases", ["office_furniture"]],
    ["Cleaning supplies", ["general_supplies"]],
    ["Hard drives", ["it_equipment"]],
    ["The manager's chair", ["office_furniture"]],
    ["Bookshelves", ["office_furniture"]],
    ["Laptops for the office", ["it_equipment"]],
    ["Wireless mice", ["it_equipment"]],
    ["Batteries", ["general_supplies"]],
    ["Kitchen knives", ["general_supplies"]],
    ["Bags of bread flour", ["baking_ingredients"]],
    ["Loaf boxes", ["packaging"]],
    ["Paper bags", ["packaging"]],
    ["Oven repair", ["services"]],
    // Side by side, the last keyword is the item.
    ["Desk stapler", ["general_supplies"]],
    ["Laptop desk", ["office_furniture"]],
    ["Printer paper", ["general_supplies"]],
    ["Chair repair", ["services"]],
    ["Dishwasher tablets", ["general_supplies"]],
    ["Bench scrapers", ["general_supplies"]],
    ["Hand cream", ["general_supplies"]],
    ["Mouse traps", ["general_supplies"]],
    // Apart, both count.
    ["Ergonomic chairs – ink black", ["office_furniture", "general_supplies"]],
    ["Chairs - laptops", ["office_furniture", "it_equipment"]],
    ["Chairs and laptops", ["office_furniture", "it_equipment"]],
    ["Chairs, laptops", ["office_furniture", "it_equipment"]],
    // Nothing matches, including words that only contain a keyword.
    ["A perch for the till", []],
    ["Chairman's portrait", []],
    ["", []]
  ])("%s", (description, expected) => {
    expect(keywordCategories(description)).toEqual(expected);
  });

  it("finds every listed keyword in its own category", () => {
    for (const lists of [CATEGORY_KEYWORDS, CONTAINER_WORDS]) {
      for (const [category, words] of Object.entries(lists)) {
        for (const word of words) {
          expect(keywordCategories(word), word).toEqual([category]);
        }
      }
    }
  });

  it("lists no keyword in two categories", () => {
    const all = [...Object.values(CATEGORY_KEYWORDS), ...Object.values(CONTAINER_WORDS)].flat();
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("isChair", () => {
  it("is true for chairs, not for things that go with them", () => {
    for (const d of ["Ergonomic office chairs with lumbar support", "Office chair", "Chairs, black", "Office chairs part no. AB-12"]) expect(isChair(d), d).toBe(true);
    for (const d of ["Chair cushions", "Chair covers", "Desk", "Chairman's portrait"]) expect(isChair(d), d).toBe(false);
  });
});

describe("purchaseCategories", () => {
  it("adds the outside answer, and keeps other beside it where no keyword matches", () => {
    expect(purchaseCategories(["Office chair"], ["it_equipment"])).toEqual(["office_furniture", "it_equipment"]);
    expect(purchaseCategories(["Office chair"], ["office_furniture"])).toEqual(["office_furniture"]);
    expect(purchaseCategories(["A perch"], ["office_furniture"])).toEqual(["office_furniture", "other"]);
    expect(purchaseCategories(["Office chair", "A perch"], [undefined, undefined])).toEqual(["office_furniture", "other"]);
  });

  it("never loses a category to an answer, whatever the wording and the answer", () => {
    const answers: (Category | undefined)[] = [undefined, "office_furniture", "it_equipment", "general_supplies", "baking_ingredients", "packaging", "services", "other"];
    const wordings = ["Office chair", "A perch", "Chairs and laptops", "Loaf boxes", ""];
    for (const a of wordings) for (const b of wordings) {
      const plain = purchaseCategories([a, b], []);
      for (const x of answers) for (const y of answers) expect(purchaseCategories([a, b], [x, y])).toEqual(expect.arrayContaining(plain));
    }
  });
});
