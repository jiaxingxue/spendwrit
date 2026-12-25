/**
 * The fixed category rule: keywords in an item's description decide its spend category, with no
 * model. The split rule groups purchases by category, so this runs whether or not the outside check
 * is on.
 *
 *   - Upper and lower case, plurals, hyphens and accents don't matter.
 *   - Side by side, the last keyword counts: "printer paper" is paper, "desk chair" is a chair.
 *   - Two-word entries win over one: "dishwasher tablets" aren't tablets.
 *   - Otherwise every match counts, and each category is checked: "chairs and laptops" is both.
 *   - Container words ("box", "bag") count only when nothing else matches: "bags of flour" is flour.
 *   - No match gives no category; the purchase is then "other".
 *
 * Known limit: unusual wording ("a perch for the till") matches nothing, so it can slip past the
 * plain split rule. A price or tier rule still applies to it.
 */
import type { Category } from "@spendwrit/contracts";

export const CATEGORY_KEYWORDS: Record<Exclude<Category, "other">, readonly string[]> = {
  office_furniture: [
    "chair", "armchair", "wheelchair", "stool", "barstool", "footstool", "bench", "seat", "seating", "sofa", "couch", "settee", "cushion",
    "desk", "table", "worktable", "workbench", "furniture", "cabinet", "cupboard", "drawer", "locker", "wardrobe",
    "bookcase", "bookshelf", "bookshelves", "shelf", "shelves", "shelving"
  ],
  it_equipment: [
    "laptop", "notebook computer", "notebook pc", "chromebook", "macbook", "computer", "pc", "desktop computer", "tablet", "ipad", "server",
    "monitor", "display screen", "projector", "printer", "scanner", "keyboard", "mouse", "mice", "webcam", "headset", "headphone",
    "phone", "smartphone", "telephone", "router", "modem", "hard drive", "ssd", "usb", "charger", "docking station", "software"
  ],
  general_supplies: [
    "paper", "pen", "pencil", "marker", "notebook", "notepad", "envelope", "folder", "binder", "stapler", "staple", "scissors", "stationery",
    "ink", "toner", "battery", "light bulb", "lamp", "mat", "tablecloth", "cloth", "towel", "tissue", "napkin", "glove", "apron",
    "soap", "detergent", "bleach", "disinfectant", "sponge", "mop", "broom", "dishwasher tablet", "cleaning tablet", "bench scraper", "hand cream", "mouse trap", "cake server", "pie server", "measuring cup",
    "egg timer", "machine oil", "engine oil", "toilet seat", "bin liner", "cleaning supply", "cleaning product",
    "dining service", "dinner service", "tea service", "knife", "knives", "spoon", "fork", "whisk", "spatula", "utensil", "tray", "bowl"
  ],
  baking_ingredients: [
    "flour", "sugar", "yeast", "butter", "margarine", "egg", "milk", "cream", "salt", "oil", "baking powder", "baking soda", "cornstarch",
    "chocolate", "cocoa", "vanilla", "cinnamon", "honey", "syrup", "jam", "almond", "walnut", "hazelnut", "raisin", "oat", "ingredient"
  ],
  packaging: [
    "packaging", "packing material", "cardboard", "carton", "paper bag", "carrier bag", "bakery bag", "bread bag", "bakery box", "cake box",
    "pastry box", "pizza box", "takeaway box", "takeout box", "takeout container", "bubble wrap", "cling film", "shrink wrap", "wrapping",
    "packing tape", "label", "sticker", "cup", "lid"
  ],
  services: [
    "service", "repair", "cleaning", "maintenance", "installation", "consulting", "consultancy", "consultant", "training", "plumbing", "plumber",
    "electrician", "inspection", "subscription"
  ]
};

/** Counted only when no keyword above matches. */
export const CONTAINER_WORDS: Partial<Record<Category, readonly string[]>> = { packaging: ["box", "bag", "sack", "container", "wrap", "tape"] };

/** The regular plural. Irregular ones ("shelves", "mice") are listed as keywords. */
function plural(word: string): string {
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return /(?:s|x|z|ch|sh)$/.test(word) ? `${word}es` : `${word}s`;
}

const BREAK = "|";
function tokens(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[,;:/&+.()[\]!?"|\n]|\s[-–—]+\s|[–—]/g, ` ${BREAK} `)
    .split(/[^a-z0-9|]+/)
    .filter(Boolean);
}

function table(words: Partial<Record<Category, readonly string[]>>): Map<string, Category> {
  return new Map(Object.entries(words).flatMap(([category, list]) => list.flatMap((w) => [w, plural(w)].map((form) => [form, category as Category] as const))));
}
const KEYWORDS = table(CATEGORY_KEYWORDS);
const CONTAINERS = table(CONTAINER_WORDS);

function match(text: string[], words: Map<string, Category>): Category[] {
  const found: Category[] = [];
  let previousEnd = -1;
  for (let i = 0; i < text.length; ) {
    // Two words before one: "paper bag" is a bag.
    const size = [2, 1].find((n) => i + n <= text.length && words.has(text.slice(i, i + n).join(" ")));
    if (size === undefined) {
      i += 1;
      continue;
    }
    if (previousEnd === i) found.pop();
    found.push(words.get(text.slice(i, i + size).join(" "))!);
    i += size;
    previousEnd = i;
  }
  return [...new Set(found)];
}

/** The categories an item's description names, in order. Empty when no keyword matches. */
export function keywordCategories(description: string): Category[] {
  const text = tokens(description);
  const found = match(text, KEYWORDS);
  return found.length > 0 ? found : match(text, CONTAINERS);
}

/**
 * Every category a purchase is checked under, once each; the first is the one shown. `answers` holds
 * the outside check's category per item, undefined where it gave none. Beside a keyword match it
 * only adds a category. It decides alone only for an item that no keyword matches.
 */
export function purchaseCategories(descriptions: readonly string[], answers: readonly (Category | undefined)[]): [Category, ...Category[]] {
  const all = descriptions.flatMap((description, i): Category[] => {
    const found = keywordCategories(description);
    const answer = answers[i];
    if (answer !== undefined) return [...found, answer];
    return found.length > 0 ? found : ["other"];
  });
  return [...new Set(all)] as [Category, ...Category[]];
}

const CHAIR_PARTS = /^(?:cushion|cover|mat|pad|leg|arm|armrest|headrest|caster|castor|wheel|glide|part|repair|rental)s?$/;

/** Whether an item is a chair, not a part for one: chairs are what the furniture price band was drawn from. */
export function isChair(description: string): boolean {
  return tokens(description).some((t, i, all) => (t === "chair" || t === "chairs") && !CHAIR_PARTS.test(all[i + 1] ?? ""));
}
