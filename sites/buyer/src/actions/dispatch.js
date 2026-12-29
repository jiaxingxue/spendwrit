// SpendWrit Buyer Desk site-action dispatch (protected path: sites/*/src/actions/).
//
// Registers the four buyer actions from the frozen contract
// packages/contracts/site-actions/buyer-actions.json with the pinned runtime and sends
// each one to the same-origin authority API (DECISIONS S3). The build copies this file to
// public/actions/dispatch.js and writes public/site-actions.js, which passes it the
// contract (scripts/build.mjs).
//
// Rules (spec MVP Profile 0.3 §3.1, §5; design §2.3):
// - A write is confirmed by the patched runtime before execute() runs. The dialog shows the
//   destination (method, origin and path), the arguments and the request ID; the same
//   request ID goes out as the Idempotency-Key header.
// - The dialog opens with summarize()'s sentence, written here from the validated arguments the
//   request will carry, never by an agent. The destination, arguments and request ID stay below it.
// - The response must carry the same request ID, or the call is an error.
// - A network failure, timeout or 5xx after a write starts throws, so the runtime reports
//   "outcome unknown" and never repeats the write. A 4xx is a refusal: nothing was done.
// - Only same-origin requests, with no Authorization header: no model key ever goes here.
/* global fetch, setTimeout, clearTimeout */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The method and path of a contract definition's destination, for the runtime's dialog. */
export function destinationOf(definition) {
  const { method, path } = definition.destination;
  return { method, path };
}

const listed = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Words that could continue our own sentence: another item, a price, a date, an address or a promise. */
const JOINS = /\b(?:and|or|plus|to|by|up|at|from|for|on|in|until|before|after|not|no|this|usd|dollars?|cents?|total|free|buy\w*|bought|pay\w*|paid|approv\w*|refund\w*|sen[dt]\w*|cost\w*|order\w*|deliver\w*)\b/i;

/**
 * Words a model or a visitor wrote, for use inside our own sentence. Invisible and direction marks go. Only
 * a short plain name stands bare; anything else is put in quotation marks (and isolated, if its letters
 * could run the other way), so it can't pass for the page's words.
 */
function theirs(text) {
  const clean = text.replace(/[\p{Z}\s]+/gu, " ").replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "").trim()
    // Only letters, digits and everyday punctuation stay. Every other mark, such as one that looks like a
    // closing quotation mark, becomes one plain apostrophe.
    .replace(/[\u2010-\u2012]/g, "-")
    .replace(/[\ua78b\ua78c\u144a]|\u{16f51}/gu, "'")
    .replace(/[^\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{M}\p{N} !#$%&()*+,./:;=?@\-\u20ac\u00a3\u00b0\u00d7\u2013\u2014\u00ae\u2122\u30fc\u3005\u30fd\u30fe\u0e46\u30fb\u3001\u3002\uff08\uff09\uff70\uff9e\uff9f\u309d\u309e]+/gu, "'").replace(/(?<![\p{L}\p{N}\p{M}])\p{M}+/gu, "").replace(/(\p{M}{2})\p{M}+/gu, "$1");
  if (/^[A-Za-z0-9][A-Za-z0-9 '/-]*$/.test(clean) && !/ [-/]/.test(clean) && clean.split(" ").length <= 5 && !JOINS.test(clean)) return inSentence(clean);
  return /^[ -~]*$/.test(clean) ? `"${clean}"` : `"\u2068${clean}\u2069"`;
}

/** "Ergonomic chairs" reads "ergonomic chairs" inside a sentence; "USB hubs" stays as it is. */
const inSentence = (text) => (/^\p{Lu}\p{Ll}/u.test(text) ? text[0].toLowerCase() + text.slice(1) : text);

/** Whole cents as a person writes them: 600000 is "$6,000", 478080 is "$4,780.80". */
function dollars({ amount_minor, currency }) {
  const digits = amount_minor % 100 === 0 ? 0 : 2;
  return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount_minor / 100);
}

/** "2027-01-30" is "30 January 2027". */
function day(date) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** What each write does, in plain words, for the confirmation dialog. */
const SUMMARIES = {
  create_requisition({ items, budget_cap, need_by, delivery_postcode }) {
    const what = items.map((i) => `${i.quantity.toLocaleString("en-US")} ${theirs(i.description)}${i.requirements.length ? ` (must have: ${listed(i.requirements.map(theirs))})` : ""}`);
    return [
      `Request ${listed(what)}, up to ${dollars(budget_cap)}, by ${day(need_by)}${delivery_postcode ? `, delivered to ${theirs(delivery_postcode)}` : ""}.`,
      "This doesn't buy anything.",
    ].join(" ");
  },
  request_quotes({ supplier_ids }) {
    const names = supplier_ids.map((id) => id.replace(/^spendwrit-supplier-([a-z])$/, (_, letter) => `Supplier ${letter.toUpperCase()}`));
    return `Ask ${listed(names)} for ${names.length === 1 ? "a signed quote" : "signed quotes"} on your request. This doesn't buy anything: nothing is paid before the policy check and any approval it needs.`;
  },
};

/** Fill "{name}" path parameters from the arguments, URL-encoded. */
export function fillPath(path, args) {
  return path.replace(/\{([A-Za-z_]\w*)\}/g, (_, key) => {
    const value = args?.[key];
    if (typeof value !== "string" || !value) throw new Error(`Missing path parameter ${key}.`);
    return encodeURIComponent(value);
  });
}

/**
 * The HTTP request an action sends: same-origin path, method, headers and JSON body.
 *
 * :param definition: One entry of the contract's definitions list.
 * :param args: The validated arguments.
 * :param requestId: The request ID the runtime showed in its dialog (writes only).
 * :param extraHeaders: The supplier test the dialog named, if any (public/demo-test.js).
 */
export function requestFor(definition, args, requestId, extraHeaders = {}) {
  const { method, path } = definition.destination;
  const headers = { accept: "application/json", ...extraHeaders };
  let body;
  if (method !== "GET") {
    const params = new Set(definition.destination.path_parameters || []);
    const fields = definition.destination.body
      ? definition.destination.body
      : Object.keys(args).filter((key) => !params.has(key));
    body = JSON.stringify(Object.fromEntries(fields.filter((key) => Object.hasOwn(args, key)).map((key) => [key, args[key]])));
    headers["content-type"] = "application/json";
  }
  if (definition.request_id) {
    if (typeof requestId !== "string" || !UUID_V4.test(requestId)) throw new Error("A write needs the UUID v4 request ID shown in the confirmation dialog.");
    headers[definition.request_id.header.toLowerCase()] = requestId;
  }
  return { method, path: fillPath(path, args), headers, body };
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Send one action and turn the response into what the agent reads.
 *
 * :return: The response body; for a refusal, {ok: false, status, reason_code, reason}.
 * :raises Error: when the outcome is unknown (network error, timeout, 5xx after a write
 *   started, or a receipt bound to another request ID).
 */
export async function send(definition, args, context, fetchImpl = fetch, extraHeaders = {}) {
  const request = requestFor(definition, args, context?.requestId, extraHeaders);
  const isWrite = Boolean(definition.request_id);
  const response = await fetchImpl(request.path, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: context?.signal,
    credentials: "same-origin",
    redirect: "error",
  });
  const data = await readJson(response);
  if (response.status >= 500) {
    const what = isWrite ? "Outcome unknown: do not retry; check the status with the same request ID." : "The service could not answer.";
    throw new Error(`${request.method} ${request.path} answered HTTP ${response.status}. ${what}`);
  }
  if (!response.ok) {
    return { ok: false, status: response.status, reason_code: data?.reason_code ?? null, reason: data?.detail ?? data?.title ?? `HTTP ${response.status}` };
  }
  if (isWrite && data?.request_id !== context.requestId) {
    throw new Error("The response is bound to another request ID than the one you confirmed. Outcome unknown: do not retry.");
  }
  return data;
}

/**
 * The answer with its reason codes also in words, so the assistant repeats the page's own sentence
 * instead of guessing from a code's name. A new request that policy blocked comes back without its
 * reason, so that is read once from the request's status. That read is short and optional: the write has
 * already happened, so a slow or failed read leaves its answer as it was.
 */
const REASON_MS = 4000;
/** Said after quotes were requested. It must hold whatever the suppliers answer. */
const QUOTES_NEXT = "Quotes usually arrive within moments and appear under Purchase status on this page. If it then says that the purchase is waiting for approval, switch to the person named there, the manager or the owner, and select Review and approve in the approver inbox.";
export async function inWords(data, explain, readStatus) {
  if (!data || typeof data !== "object") return data;
  let codes = data.reason_codes ?? (data.reason_code ? [data.reason_code] : []);
  if (data.state === "blocked" && !codes.length) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, REASON_MS, null); });
    try { codes = (await Promise.race([readStatus(data.request_id), late]))?.reason_codes ?? []; } catch { /* the status can still be asked for */ } finally { clearTimeout(timer); }
  }
  const { why, next } = explain(codes);
  if (data.state === "quotes_requested") return { ...data, what_the_visitor_can_do: QUOTES_NEXT };
  return { ...data, ...(data.state === "blocked" && !(codes.length === 1 && codes[0] === "QUOTES_INSUFFICIENT") ? { quotes: "Not possible for this request: the authority refuses them once it is blocked. Do not offer them." } : {}), ...(why.length ? { why_in_plain_words: why.join(" ") } : {}), ...(next ? { what_the_visitor_can_do: next } : {}) };
}

/**
 * Register every action in the contract with the runtime.
 *
 * :param actions: The runtime's registrar ({register(definition)}).
 * :param contract: packages/contracts/site-actions/buyer-actions.json.
 * :param explain: public/reasons.js explain, which puts reason codes in words.
 * :param tests: public/demo-test.js { tests, header }: says in the dialog that a request is a supplier
 *   test, and sends exactly what the dialog said.
 */
export function registerContractActions(actions, contract, fetchImpl = fetch, explain = null, tests = null) {
  const listed = contract.actions.agentTools;
  const status = contract.definitions.find((d) => d.register.name === "get_request_status");
  for (const definition of contract.definitions) {
    if (!listed.includes(definition.register.name)) continue;
    const summary = SUMMARIES[definition.register.name];
    const testable = definition.register.name === "create_requisition" ? tests : null;
    actions.register({
      ...definition.register,
      destination: destinationOf(definition),
      ...(summary ? { summarize: (args) => [testable?.tests.say(args), summary(args)].filter(Boolean).join(" ") } : {}),
      execute: async (args, context) => {
        const started = Date.now();
        const test = testable?.tests.take(args) ?? null;
        const data = await send(definition, args, context, fetchImpl, test ? { [testable.header]: test } : {});
        if (test) testable.tests.answered(test, data);
        // The authority's own sentence says what to do; its code is a general one and would explain something else.
        if (test && data?.ok === false) return { ...data, why_in_plain_words: data.reason };
        // Never let the extra read run into the action's own time limit: that would call a finished write unknown.
        const time = (definition.register.timeoutMs ?? 0) - (Date.now() - started) > 2 * REASON_MS;
        return explain ? inWords(data, explain, async (request_id) => time && send(status, { request_id }, { signal: context?.signal }, fetchImpl)) : data;
      },
    });
  }
}
