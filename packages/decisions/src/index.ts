/**
 * @spendwrit/decisions (WS9): the Jev decision layer. Server side only. Jev can only make an outcome
 * stricter, and it is never in the payment authorization path. See README.md.
 */
export { combine, jevVerdict, rank, strictest, SAFETY_KINDS } from "../combiner/index.js";
export type { CombineInput, CombineOptions, CombinedOutcome, EarlierJev, JevVerdict } from "../combiner/index.js";
export { createJevClient } from "./jev-client.js";
export type { JevClientOptions, JevTransport } from "./jev-client.js";
export { createProviderTransport, LEDGER_ACCOUNTS } from "./transport.js";
export type { ProviderTransportOptions, SpendGuard } from "./transport.js";
export { MODEL_VERSION, NANOS_PER_USD, PROVIDER_MODEL, PROVIDER_URL } from "./provider.js";
export { createReplayClient, canonicalJson, recordingKey, RecordingError } from "./replay-client.js";
export type { RecordedDecision, ReplayClient, ReplayClientOptions } from "./replay-client.js";
export { interpret } from "./interpret.js";
export type { JevRawAnswer } from "./interpret.js";
export { OPTION_SETS, optionFor, isSupportedKind } from "./option-sets.js";
export type { OptionEntry, SupportedKind } from "./option-sets.js";
export { DEFAULT_THETA, validateTheta, ThetaConfigError } from "./theta.js";
export type { ThetaConfig, ThetaEntry } from "./theta.js";
export { RECORDED_DECISIONS } from "../fixtures/recorded/index.js";
