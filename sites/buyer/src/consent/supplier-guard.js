// Fixed checks around supplier questions (Buyer Desk chat). They run in code, whatever the
// model does, and need no change to the vendored runtime. Protected path
// (.github/protected-paths.txt); the build copies this folder to public/consent/.
//
// 1. Before the consent card: a question to a supplier must not carry an amount of money, the
//    budget, another supplier or an internal ID. The runtime would send the model's words as
//    they are, and its card shows only their first 140 characters. A refused question is never
//    shown or sent; the agent reads why and can ask again without it.
// 2. After a supplier answers: its agents must have read that supplier's own catalogue during
//    this call. If they did not (no tool, an error, an empty reply), or if the answer names an SKU
//    or dollar price that is not in it, a fixed sentence with no product or price replaces it.
//    What the buyer's own agents write is not checked here; their instructions cover that.
//
// The runtime calls engine.requestConsent, engine.resolveRemote and engine.actions.execute by
// name each time, so replacing them on the engine is enough. requestConsent is checked rather
// than onConsent, because "Always allow" skips onConsent.

/* global URL */

/** Format and invisible characters, which could split a number or a word. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const plain = (text) => String(text ?? "").normalize("NFKC").replace(INVISIBLE, "").replace(/\s+/g, " ");

const CODES = "USD|US\\$|EUR|GBP|CAD|AUD|JPY|CHF|dollars?|bucks|cents?|euros?|pounds sterling";
const MONEY = [
  /[$€£¥₹]\s*\d|\d\s*[$€£¥₹]/,
  new RegExp(`\\b(?:${CODES})\\s*:?\\s*\\d`, "i"),
  new RegExp(`\\d\\s*-?(?:US\\s+)?(?:${CODES})\\b`, "i"),
  /\b(?:hundred|thousand|grand|million)\b/i, // amounts in words
  /\d\s*(?:grand|hundred|thousand|million)\b/i,
  /\b\d+\.\d{2}(?![\d.]|\s*(?:mm|cm|m|kg|g|lbs?|inch|inches)\b)/, // 279.00
  /\d(?:[\d ,.'’_]*\d)?\s*k?\s*(?:each|apiece|per (?:chair|unit|piece|item|desk|seat|one)|a (?:chair|unit|piece))\b/i, // a unit price
  /[^\p{ASCII}\P{Nd}]/u, // digits of another script
];
const BUDGET = /\bbudget|\bspend(?:ing)?\s+(?:cap|limit|up to|at most)|\b(?:price|cost|total)\s+(?:cap|ceiling|limit)\b|\b(?:our|the buyer's|their) (?:limit|ceiling|cap|maximum|funds)\b|\b(?:most|maximum|max) (?:we|they|the (?:buyer|customer|visitor)|i) (?:can|will|would|could|want to) (?:pay|spend|afford)|\bwilling to (?:pay|spend)|\bcan(?:not|'t)? afford|\bapproval (?:limit|threshold)/i;
/** "budget" as a kind of product, not the buyer's budget. */
const BUDGET_PRODUCT = /\bbudget[- ](?:friendly|priced)\b|\bbudget (?:chair|desk|model|option|line|range|version)s?\b/gi;
const OTHERS = /\b(?:an)?other (?:supplier|vendor|seller|store|shop|compan(?:y|ie))s?\b|\banother (?:quote|offer|bid|price)\b|\b(?:competing|competitors?|rival)\b|\b(?:quoted|offered|cheaper|priced)\b[^.?!]*\belsewhere\b/i;
const IDS = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  // services/authority/src/ids.ts prefixes, and actor IDs.
  /\b(?:req|dec|qrq|awd|rcpt|whd|ksw|apc|chl|mdc|usr|svc|agt)_[A-Za-z0-9_-]{4,}/i,
  /\b(?:req|po|inv|rcpt)-?\d{3,}/i,
  /\b(?:request|requisition|receipt|mandate|approval|award|decision) (?:id|number|no\.?|#)/i,
];

/** What a number may count or measure in a product question. */
const MEASURE = /^\s*-?(?:mm|cm|m|km|inch(?:es)?|ft|feet|kg|g|gsm|lbs?|oz|tons?|ml|l|gb|tb|mb|mhz|ghz|hz|w|watts?|v|volts?|dpi|rpm|fps|nits|lumens|pixels|px|degrees?|percent|hours?|hrs?|days?|weeks?|months?|years?|cycles|sheets?|reams?|pages)\b|^\s*[%°]/i;
/** Things a buyer counts. */
const THING = "(?:units?|pieces?|pcs|items?|chairs?|desks?|seats?|monitors?|screens?|laptops?|cabinets?|sacks?|boxes|people|staff|employees)\\b";
const COUNT = new RegExp(`^\\s*-?${THING}`, "i");
/** The same with one or two describing words between ("200 ergonomic chairs"), not a verb or a preposition. */
const COUNT_OF = new RegExp(`^\\s+(?:(?!(?:for|per|on|in|to|of|and|or|with|is|at|by|from|as|max|total|each|all|a|an|the|us|them|me|budget|if|when|will|would|can|could|should|must|buys?|gets?|covers?|pays?|fits?)\\b)[a-z][a-z-]*\\s+){1,2}${THING}`, "i");
const LIMIT = /(?:[$€£¥₹]|\b(?:under|below|less than|no more than|not more than|at most|up to|max(?:imum)?(?: of)?|within|cap(?:ped)?(?: at| of)?|limit(?:ed)?(?: to| of| is)?|exceed(?:ing)?|beat|match|pay|spend|quoted|offers?|offered|costs?|budget(?: is| of)?|USD))\s*$/i;
const SPEND = /^\s*(?:to (?:spend|work with|pay)|or less|at most|budget|USD|dollars?)\b/i;
/** The same signs before or after a number that could also be a year ("under 2030", but "within 2027"). */
const YEAR_LIMIT = /(?:[$€£¥₹]|\b(?:under|below|less than|no more than|not more than|at most|max(?:imum)?(?: of)?|cap(?:ped)?(?: at| of)?|exceed(?:ing)?|beat|match|pay|spend|quoted|costs?|budget(?: is| of)?|USD))\s*$/i;
const YEAR_SPEND = /^\s*(?:in total|total|all in)\b/i;
/** The words before a model number ("the ErgoLine 220", "model 300"), and around a screen format ("4K", "1920 x 1080"). */
const MODEL = /\b(?:[A-Z][a-z]+[A-Z]\w*|[Mm]odel|[Ss]eries|[Vv]ersion)\s$/;
const NAME = /(?:[^.?!:\s]\s+(?!(?:Budget|Total|Price|Max|Maximum|Limit|Cap|Under|Below|About|Around|Spend|Pay)\b)[A-Z][a-z]+)\s$/;
const SCREEN = /^\s*-?(?:uhd|screens?|displays?|monitors?|resolution|video|webcams?|panels?|tvs?)\b/i;
const SCREEN_BEFORE = /\b(?:monitors?|screens?|displays?|resolution|supports?)\s$/i;

/**
 * The numbers in a text that could be money: { value, limit, name }. "6k", "6,000", "6 000", "6.000"
 * and "6'000" are all 6000. Left out: a number with a unit and part
 * of a code (A-CHAIR-220, 1080p). `name` marks a likely year, model number, screen format or quantity: it
 * is still refused when the visitor used the same number for an amount.
 */
function moneyLike(text) {
  const out = [];
  for (const m of text.matchAll(/\d{1,3}(?:[ ,.'’_]\d{3})+(?!\d)|\d+(?:\.\d+)?/g)) {
    const before = text.slice(0, m.index);
    let after = text.slice(m.index + m[0].length);
    const grouped = /[ ,.'’_]\d{3}$/.test(m[0]);
    let value = Number(grouped ? m[0].replace(/[ ,.'’_]/g, "") : m[0]);
    const k = /^\s?k\b/i.exec(after);
    if (k) { value *= 1000; after = after.slice(k[0].length); }
    if (/[A-Za-z][-_]?$/.test(before) || /\b(?:ISO|EN|DIN|ANSI|BIFMA)\s$/.test(before)) continue;
    const limit = LIMIT.test(before) || SPEND.test(after);
    const year = !grouped && !k && value >= 2024 && value <= 2035 && !YEAR_LIMIT.test(before) && !SPEND.test(after) && !YEAR_SPEND.test(after);
    const name = year || (k ? SCREEN.test(after) || SCREEN_BEFORE.test(before)
      : MODEL.test(before) || /^\s*[x×]\s*\d{3}/i.test(after) || /\d{3}\s*[x×]\s*$/i.test(before)
        || (value < 1000 && (NAME.test(before) || COUNT_OF.test(after))));
    if (!name && (MEASURE.test(after) || COUNT.test(after) || (!k && /^[A-Za-z]/.test(after)))) continue;
    out.push({ value, limit, name });
  }
  return out;
}

/** The amounts of 100 or more that a visitor's text may mean as money, with or without a currency. */
export const amountsIn = (text) => new Set(moneyLike(plain(text)).filter((n) => !n.name && n.value >= 100).map((n) => n.value));

/**
 * Why a question may not go to a supplier ([] = it may). It is a check on patterns, so it can't
 * catch every paraphrase; the visitor still sees the question on the consent card.
 *
 * :param text: The whole question the runtime would send.
 * :param to: { label, host } of the supplier it goes to; its own name is fine.
 * :param known: Amounts the visitor or a requisition named, or another supplier's prices.
 */
export function questionProblems(text, to = {}, known = new Set()) {
  const q = plain(text);
  const problems = [];
  if (MONEY.some((re) => re.test(q)) || moneyLike(q).some((n) => n.value >= 100 && (known.has(n.value) || (!n.name && (n.value >= 1000 || n.limit))))) problems.push("an amount of money");
  if (BUDGET.test(q.replace(BUDGET_PRODUCT, ""))) problems.push("the budget");
  const own = /\bsupplier[ _-]?([a-c])\b/i.exec(`${to.label ?? ""} ${to.host ?? ""}`)?.[1]?.toLowerCase();
  const named = [
    // "your company a small business" names nobody.
    ...[...q.replace(/\b(your company) a(?= [a-z])/g, "$1").matchAll(/\b(?:supplier|vendor|seller|company)s?[ _-]+([a-c])\b((?:\s*(?:,|and|or|&|\/)+\s*[a-c]\b)*)/gi)].flatMap((m) => [m[1], ...(m[2].match(/\b[a-c]\b/gi) ?? [])]),
    ...[...q.matchAll(/\b([ABC])['’]s\b/g)].map((m) => m[1]),
  ].map((x) => x.toLowerCase());
  if (OTHERS.test(q) || named.some((x) => x !== own)) problems.push("another supplier");
  if (IDS.some((re) => re.test(q))) problems.push("an internal ID");
  return problems;
}

/** Every unit price a catalogue publishes, in cents: { price, from, saving }; `from` is the quantity it starts at. */
const unitPrices = ({ items, volume_rules }) => items.flatMap(({ unit_amount: { amount_minor: list } }) => [
  { price: list, from: 1 },
  ...(volume_rules ?? []).flatMap((r) => {
    const price = Math.round((list * (10_000 - r.discount_bp)) / 10_000);
    return [{ price, from: r.min_quantity ?? 1 }, { price: list - price, from: r.min_quantity ?? 1, saving: true }];
  }),
]);

const WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50 };

/**
 * True when a supplier's answer names an SKU or a price in dollars that its catalogue does not
 * have. A price may be a list price, a published volume price or its saving, or one of those times
 * a quantity that the question or the answer names.
 */
export function offCatalogue(text, catalogue, question = "") {
  // The text can be JSON, where a line break is the two characters "\n".
  const t = plain(String(text).replace(/\\[nrtbf]/g, " "));
  const skus = new Set(catalogue.items.map((i) => i.sku));
  if ([...t.matchAll(/\b[A-Z]-[A-Z]{2,}[A-Z0-9-]*\b/g)].some((m) => !skus.has(m[0]))) return true;
  const prices = unitPrices(catalogue).filter((p) => p.price > 0);
  const said = `${t} ${plain(question)}`;
  const numbers = [...said.matchAll(/(?<![\d.,$-]|\$\s)\d{1,3}(?:,\d{3})+(?![\d.])|(?<![\d.,$-]|\$\s)\d+(?![\d,]*\.?\d)/g)].map((m) => Number(m[0].replace(/,/g, "")));
  const quantities = new Set([...numbers, ...(said.toLowerCase().match(/\b[a-z]+\b/g) ?? []).map((w) => WORDS[w] ?? 0)]);
  return [...t.matchAll(/\$\s?(\d[\d,]*(?:\.\d{1,2})?)(\s*(?:each\b|apiece\b|(?:\/\s*|per |an? )(?:chair|unit|piece|item|desk|seat|one|ea|sack|box|monitor|laptop|cabinet)\b))?/gi)].some((m) => {
    const minor = Math.round(Number(m[1].replace(/,/g, "")) * 100);
    return !prices.some(({ price, from }) => {
      if (minor === price) return true;
      const n = minor / price;
      return !m[2] && Number.isInteger(n) && n >= from && quantities.has(n);
    });
  });
}

/** What the agent reads when its question is refused. It never repeats the refused words. */
export const refusal = (problems) => `Question not sent: it contains ${problems.join(" and ")}. `
  + "A question to a supplier must never contain the budget, any amount of money, another supplier or an internal ID. "
  + "Ask again with only the product question.";

/** The fixed answer when a supplier's catalogue was not read. */
export const unreadCatalogue = (name) => `${name}: the catalogue could not be read, so there is no product or price to report from this supplier.`;

/** The fixed answer when a supplier's agents read its catalogue and still named something else. */
export const wrongAnswer = (name) => `${name}: its answer named a product or price that is not in its catalogue, so it is left out. Ask again to retry.`;

/** True when a get_catalogue result is a catalogue with at least one item. */
const isCatalogue = (r) => r?.ok !== false && Array.isArray(r?.items) && r.items.length > 0;

/**
 * Put both checks on the engine.
 *
 * :param engine: The booted runtime engine.
 * :param onSession: Called once with each supplier session, before it is first used.
 */
export function guardSuppliers(engine, { onSession = () => {} } = {}) {
  const known = new Set();
  const read = new Map(); // supplier base -> { catalogue, count } as last read
  const labels = new Map(); // supplier host -> the name on its consent card
  const guarded = new WeakSet();
  const note = (text) => { for (const n of amountsIn(text)) known.add(n); };
  const nameOf = (base) => { const { host } = new URL(base); return labels.get(host) ?? host; };

  const runTurn = engine.runTurn.bind(engine);
  engine.runTurn = (text, options) => { note(text); return runTurn(text, options); };
  // What the visitor adds while a turn is running goes through the stream, not runTurn.
  const streamTurn = engine.streamTurn.bind(engine);
  engine.streamTurn = (...args) => {
    const stream = streamTurn(...args);
    const { steer } = stream;
    stream.steer = (text) => { note(text); return steer(text); };
    return stream;
  };

  const execute = engine.actions.execute.bind(engine.actions);
  engine.actions.execute = async (plan, ...rest) => {
    for (const { args } of plan) {
      const minor = args?.budget_cap?.amount_minor;
      if (Number.isSafeInteger(minor) && minor >= 10_000) known.add(minor).add(Math.floor(minor / 100));
    }
    const receipts = await execute(plan, ...rest);
    (receipts ?? []).forEach((receipt, i) => {
      const entry = plan[i]?.entry;
      if (entry?.name !== "get_catalogue") return;
      if (receipt?.status !== "succeeded" || !isCatalogue(receipt.result)) {
        const error = receipt?.error ?? receipt?.result?.error ?? receipt?.result?.status ?? receipt?.status ?? "no answer";
        engine.trace?.note("supplier_failed", { peerOrigin: new URL(entry.base).host, error: `get_catalogue: ${typeof error === "object" ? JSON.stringify(error) : error}` });
        return;
      }
      read.set(entry.base, { catalogue: receipt.result, count: (read.get(entry.base)?.count ?? 0) + 1 });
    });
    return receipts;
  };

  /** Amounts one supplier must not hear: the visitor's, and the other suppliers' published prices. */
  const secretsFor = (host) => new Set([...known, ...[...read].filter(([base]) => new URL(base).host !== host)
    .flatMap(([, { catalogue }]) => unitPrices(catalogue).filter((p) => !p.saving).flatMap(({ price }) => [price / 100, Math.floor(price / 100), Math.round(price / 100)]))]);

  const requestConsent = engine.requestConsent.bind(engine);
  engine.requestConsent = async (info, composition) => {
    if (info?.kind === "network") {
      labels.set(info.peerOrigin, info.peerLabel);
      const problems = questionProblems(info.requestText, { label: info.peerLabel, host: info.peerOrigin }, secretsFor(info.peerOrigin));
      if (problems.length) {
        engine.trace?.note("supplier_question_refused", { peerOrigin: info.peerOrigin, problems });
        throw new Error(refusal(problems));
      }
    }
    return requestConsent(info, composition);
  };

  /** Run one supplier step; if it fails, the agent reads the fixed sentence. The trace keeps the cause. */
  const orUnread = async (base, step) => {
    try { return await step(); } catch (cause) {
      if (/^COMPOSITION_/.test(cause?.code ?? "")) throw cause; // the runtime words these itself
      engine.trace?.note("supplier_failed", { peerOrigin: new URL(base).host, error: String(cause?.message ?? cause) });
      const text = unreadCatalogue(nameOf(base));
      throw Object.assign(new Error(text, { cause }), { toolResult: text });
    }
  };

  const resolveRemote = engine.resolveRemote.bind(engine);
  engine.resolveRemote = async (ref, ...rest) => {
    const session = await orUnread(new URL(ref, engine.top?.base), () => resolveRemote(ref, ...rest));
    if (guarded.has(session)) return session;
    guarded.add(session);
    onSession(session);
    const invoke = session.invoke.bind(session);
    session.invoke = async (...call) => {
      const before = read.get(session.base)?.count ?? 0;
      const answer = await orUnread(session.base, () => invoke(...call));
      const now = read.get(session.base);
      const unread = (now?.count ?? 0) <= before;
      // The model reads the whole result as JSON, so every part of it is checked.
      if (!unread && !offCatalogue(JSON.stringify(answer.result), now.catalogue, call[0]?.user_message?.text)) return answer;
      engine.trace?.note("supplier_answer_replaced", { peerOrigin: new URL(session.base).host, reason: unread ? "catalogue not read" : "not in its catalogue" });
      // A new result, never a copy: the old one can hold the same words in other fields.
      const text = (unread ? unreadCatalogue : wrongAnswer)(nameOf(session.base));
      return { slyData: answer.slyData, result: { cruse: 1, text, presentation: null, source: answer.result?.source } };
    };
    return session;
  };
  return engine;
}
