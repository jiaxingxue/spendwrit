// The owner's passkey in the browser (W3C Web Authentication): make one on this device, and answer one
// question with it. The private key never leaves the device, and the authority checks every answer
// itself. In this sandbox a visitor registers their own device for their own demo run: that shows the
// step and proves nothing about who they are. The inbox says so.
/* global navigator, window, btoa, atob */
import { requestJson } from "./dom.js";

const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decode = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** False in browsers and in-app browsers that offer pages no passkeys. */
export function passkeysWork(win = window) {
  return typeof win.PublicKeyCredential === "function" && typeof win.navigator?.credentials?.create === "function";
}

/** What went wrong, in words, for an error of the browser's own passkey window. */
export function passkeyProblem(error) {
  if (error?.name === "NotAllowedError") return "The passkey step was cancelled or took too long. Nothing was approved.";
  if (error?.name === "InvalidStateError") return "This device already has a passkey for this demo run. Use that one.";
  if (error?.name === "NotSupportedError" || error?.name === "ConstraintError") return "This device can't make a passkey here. It needs a screen lock, such as a fingerprint, face or PIN.";
  return "The passkey step did not work on this device. Nothing was approved.";
}

async function ask(api, path, init, timeoutMs) {
  try {
    const { status, body } = await requestJson(api, path, init, timeoutMs);
    if (status === 200 || status === 201) return { ok: true, body };
    return { ok: false, reason: body?.detail ?? body?.title ?? `The authority answered HTTP ${status}.` };
  } catch {
    return { ok: false, reason: "The authority could not be reached. Nothing was approved." };
  }
}

/** The authority's question about one card: { ok, body: { challenge_id, challenge, credential_ids, … } }. */
export const askAbout = (api, card_id, timeoutMs) => ask(api, `/api/approvals/${encodeURIComponent(card_id)}/step-up-challenge`, {}, timeoutMs);

/** What is needed to make a passkey. Read it before the button is pressed: some browsers open their window only right after a press. */
export const askToRegister = (api, timeoutMs) => ask(api, "/api/passkeys/challenge", {}, timeoutMs);

/** Make a passkey on this device and register it. Call straight from a button press. */
export async function register(api, options, { credentials = navigator.credentials, timeoutMs } = {}) {
  const credential = await credentials.create({
    publicKey: {
      challenge: decode(options.challenge),
      rp: { id: options.rp_id, name: options.rp_name },
      user: { id: decode(options.user.id), name: options.user.name, displayName: options.user.name },
      pubKeyCredParams: options.algorithms.map((alg) => ({ type: "public-key", alg })),
      excludeCredentials: options.exclude_credential_ids.map((id) => ({ type: "public-key", id: decode(id) })),
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
      attestation: "none",
      timeout: options.timeout_ms,
    },
  });
  const r = credential.response;
  return ask(api, "/api/passkeys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challenge_id: options.challenge_id, credential_id: encode(credential.rawId), public_key: encode(r.getPublicKey()), alg: r.getPublicKeyAlgorithm(), client_data_json: encode(r.clientDataJSON), authenticator_data: encode(r.getAuthenticatorData()) }),
  }, timeoutMs);
}

/** Answer the question with a registered passkey: `step_up` of the approval. Call straight from a button press. */
export async function answer(question, { credentials = navigator.credentials } = {}) {
  const credential = await credentials.get({
    publicKey: {
      challenge: decode(question.challenge),
      rpId: question.rp_id,
      allowCredentials: question.credential_ids.map((id) => ({ type: "public-key", id: decode(id) })),
      userVerification: "required",
      timeout: question.timeout_ms,
    },
  });
  const r = credential.response;
  return { method: "webauthn_passkey", credential_id: encode(credential.rawId), challenge_id: question.challenge_id, assertion: { client_data_json: encode(r.clientDataJSON), authenticator_data: encode(r.authenticatorData), signature: encode(r.signature) } };
}
