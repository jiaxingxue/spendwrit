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
// - The response must carry the same request ID, or the call is an error.
// - A network failure, timeout or 5xx after a write starts throws, so the runtime reports
//   "outcome unknown" and never repeats the write. A 4xx is a refusal: nothing was done.
// - Only same-origin requests, with no Authorization header: no model key ever goes here.
/* global fetch */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The method and path of a contract definition's destination, for the runtime's dialog. */
export function destinationOf(definition) {
  const { method, path } = definition.destination;
  return { method, path };
}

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
 */
export function requestFor(definition, args, requestId) {
  const { method, path } = definition.destination;
  const headers = { accept: "application/json" };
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
export async function send(definition, args, context, fetchImpl = fetch) {
  const request = requestFor(definition, args, context?.requestId);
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
 * Register every action in the contract with the runtime.
 *
 * :param actions: The runtime's registrar ({register(definition)}).
 * :param contract: packages/contracts/site-actions/buyer-actions.json.
 */
export function registerContractActions(actions, contract, fetchImpl = fetch) {
  const listed = contract.actions.agentTools;
  for (const definition of contract.definitions) {
    if (!listed.includes(definition.register.name)) continue;
    actions.register({
      ...definition.register,
      destination: destinationOf(definition),
      execute: (args, context) => send(definition, args, context, fetchImpl),
    });
  }
}
