// Fixed checks around supplier questions (Buyer Desk chat). They run in code, whatever the
// model does, and need no change to the vendored runtime. Protected path
// (.github/protected-paths.txt); the build copies this folder to public/consent/.
//
// 1. Before the consent card: a question to a supplier must not carry an amount of money, the
//    budget, another supplier or an internal ID. The runtime would send the model's words as
//    they are, and its card shows only their first 140 characters. A refused question is never
//    shown or sent; the agent reads why and can ask again without it.
// 2. After a supplier answers: its agents must have read that supplier's own catalogue during
//    this call. If they did not (no tool, an error, an empty reply), their words are replaced by
//    a fixed sentence that names no product or price.
//
// The runtime calls engine.requestConsent, engine.resolveRemote and engine.actions.execute by
// name each time, so replacing them on the engine is enough. requestConsent is checked rather
// than onConsent, because "Always allow" skips onConsent.

/* global URL */

/** Zero-width and other invisible characters, which could split a number or a word. */
const INVISIBLE = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g;
const plain = (text) => String(text ?? "").normalize("NFKC").replace(INVISIBLE, "").replace(/\s+/g, " ");

const CODES = "USD|US\\$|EUR|GBP|CAD|AUD|JPY|CHF|dollars?|bucks|cents?|euros?|pounds sterling";
const MONEY = [
  /[$€£¥₹]\s*\d|\d\s*[$€£¥₹]/,
  new RegExp(`\\b(?:${CODES})\\s*:?\\s*\\d`, "i"),
  new RegExp(`\\d[\\d,.]*\\s*(?:k|thousand|hundred|million)?\\s*-?(?:US\\s+)?(?:${CODES})\\b`, "i"),
  new RegExp(`\\b(?:hundred|thousand|grand|million)\\s+(?:US\\s+)?(?:${CODES})\\b`, "i"),
  // "under 6,000", "max 5999", "up to 6k": a limit with a number too large to be a small quantity.
  /\b(?:under|below|less than|no more than|not more than|at most|up to|max(?:imum)?(?: of)?|within|cap(?:ped)?(?: at| of)?|limit(?:ed)?(?: to| of)?|exceed(?:ing)?)\s+(?:\d{1,3}(?:[,.]\d{3})+|\d{4,}|\d+(?:\.\d+)?\s?k)\b/i,
];
const BUDGET = /\bbudget|\bspend(?:ing)?\s+(?:cap|limit|up to|at most)|\b(?:price|cost|total)\s+(?:cap|ceiling|limit)\b|\b(?:most|maximum|max) (?:we|they|the (?:buyer|customer|visitor)|i) (?:can|will|would|could|want to)\b|\bwilling to (?:pay|spend)|\bcan(?:not|'t)? afford|\bapproval (?:limit|threshold)/i;
const OTHERS = /\b(?:an)?other (?:supplier|vendor|seller|store|quote|offer|bid)s?\b|\b(?:competing|competitors?|rival) ?(?:supplier|vendor|quote|offer|price|bid)?s?\b|\bcheaper than\b/i;
const IDS = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  // services/authority/src/ids.ts prefixes, and actor IDs.
  /\b(?:req|dec|qrq|awd|rcpt|whd|ksw|apc|chl|mdc|usr|svc|agt)_[A-Za-z0-9_-]{4,}/i,
  /\b(?:request|requisition|receipt|mandate|approval|award|decision) (?:id|number|no\.?|#)/i,
];

/** The amounts of money of 100 or more in a text, as whole major units ("$6,000" and "6k USD" give 6000). */
export function amountsIn(text) {
  const out = new Set();
  for (const m of plain(text).matchAll(/([$€£¥₹]\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s?(k\b)?(\s*(?:USD|EUR|GBP|dollars?|bucks)\b)?/gi)) {
    const value = Number(m[2].replace(/,/g, "")) * (m[3] ? 1000 : 1);
    if ((m[1] || m[4]) && value >= 100) out.add(value);
  }
  return out;
}

/**
 * Why a question may not go to a supplier ([] = it may).
 *
 * :param text: The whole question the runtime would send.
 * :param to: { label, host } of the supplier it goes to; its own name is fine.
 * :param known: Amounts the visitor or a requisition named, refused even as bare numbers.
 */
export function questionProblems(text, to = {}, known = new Set()) {
  const q = plain(text);
  const problems = [];
  const bare = [...q.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g)].map((m) => Number(m[0].replace(/,/g, "")));
  if (MONEY.some((re) => re.test(q)) || bare.some((n) => known.has(n))) problems.push("an amount of money");
  if (BUDGET.test(q)) problems.push("the budget");
  const own = /\bsupplier[ _-]?([a-c])\b/i.exec(`${to.label ?? ""} ${to.host ?? ""}`)?.[1]?.toLowerCase();
  const named = [...q.matchAll(/\bsuppliers?[ _-]+([a-c])\b((?:\s*(?:,|and|or|&|\/)+\s*[a-c]\b)*)/gi)]
    .flatMap((m) => [m[1], ...(m[2].match(/\b[a-c]\b/gi) ?? [])]).map((x) => x.toLowerCase());
  if (OTHERS.test(q) || named.some((x) => x !== own)) problems.push("another supplier");
  if (IDS.some((re) => re.test(q))) problems.push("an internal ID");
  return problems;
}

/** What the agent reads when its question is refused. It never repeats the refused words. */
export const refusal = (problems) => `Question not sent: it contains ${problems.join(" and ")}. `
  + "A question to a supplier must never contain the budget, any amount of money, another supplier or an internal ID. "
  + "Ask again with only the product question.";

/** The fixed answer when a supplier's catalogue was not read. */
export const unreadCatalogue = (name) => `${name}: the catalogue could not be read, so there is no product or price to report from this supplier.`;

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
  const reads = new Map(); // supplier base -> catalogues read so far
  const labels = new Map(); // supplier host -> the name on its consent card
  const guarded = new WeakSet();

  const runTurn = engine.runTurn.bind(engine);
  engine.runTurn = (text, options) => {
    for (const n of amountsIn(text)) known.add(n);
    return runTurn(text, options);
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
      if (entry?.name === "get_catalogue" && receipt.status === "succeeded" && isCatalogue(receipt.result)) reads.set(entry.base, (reads.get(entry.base) ?? 0) + 1);
    });
    return receipts;
  };

  const requestConsent = engine.requestConsent.bind(engine);
  engine.requestConsent = async (info, composition) => {
    if (info?.kind === "network") {
      labels.set(info.peerOrigin, info.peerLabel);
      const problems = questionProblems(info.requestText, { label: info.peerLabel, host: info.peerOrigin }, known);
      if (problems.length) {
        engine.trace?.note("supplier_question_refused", { peerOrigin: info.peerOrigin, problems });
        throw new Error(refusal(problems));
      }
    }
    return requestConsent(info, composition);
  };

  const resolveRemote = engine.resolveRemote.bind(engine);
  engine.resolveRemote = async (...args) => {
    const session = await resolveRemote(...args);
    if (guarded.has(session)) return session;
    guarded.add(session);
    onSession(session);
    const invoke = session.invoke.bind(session);
    session.invoke = async (...call) => {
      const before = reads.get(session.base) ?? 0;
      const answer = await invoke(...call);
      if ((reads.get(session.base) ?? 0) > before) return answer;
      const host = new URL(session.base).host;
      engine.trace?.note("supplier_answer_replaced", { peerOrigin: host, reason: "catalogue not read" });
      return { ...answer, result: { ...answer.result, text: unreadCatalogue(labels.get(host) ?? host), presentation: null } };
    };
    return session;
  };
  return engine;
}
