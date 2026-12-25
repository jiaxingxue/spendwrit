/**
 * The outside AI decision service: its name, address, pinned model and price, in this one file.
 * Pages and docs say "an outside AI decision service" until the company agrees in writing to be named.
 */
export const PROVIDER_URL = "https://api.typesafe.ai/v1/systemone";
/** Pinned: a version ID, never an alias, so answers can't change underneath the thresholds. */
export const PROVIDER_MODEL = "jev-1.16.0";
/** Billionths of a US dollar per input token: the standard $0.042 per million. Output is free. */
export const NANOS_PER_INPUT_TOKEN = 42;
export const NANOS_PER_USD = 1_000_000_000;
/** Version of the questions in ../prompts. Change it with any wording change. */
export const QUESTIONS_VERSION = "1.0.0";
/** What decisions and receipts record. */
export const MODEL_VERSION = `${PROVIDER_MODEL}+q${QUESTIONS_VERSION}`;
