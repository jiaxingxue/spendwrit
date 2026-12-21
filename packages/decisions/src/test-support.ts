/**
 * Test support (not shipped): ajv with the contract schemas and a request builder for recordings.
 * ajv and ajv-formats come from the root devDependencies. All data is synthetic.
 */
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SCHEMA_NAMES, type DecisionRequest } from "@spendwrit/contracts";
import type { RecordedDecision } from "./replay-client.js";

const require = createRequire(import.meta.url);
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => Ajv2020;

function buildAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "x-unverified", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-mapping", schemaType: "object" });
  for (const name of SCHEMA_NAMES) {
    ajv.addSchema(JSON.parse(readFileSync(require.resolve(`@spendwrit/contracts/schemas/${name}.json`), "utf8")) as object);
  }
  return ajv;
}

const ajv = buildAjv();
const requestValidator = ajv.getSchema("https://spendwrit.dev/contracts/v1/decision-request.json") as ValidateFunction;
const responseValidator = ajv.getSchema("https://spendwrit.dev/contracts/v1/decision-response.json") as ValidateFunction;

export function schemaErrors(kind: "request" | "response", value: unknown): string | null {
  const validate = kind === "request" ? requestValidator : responseValidator;
  return validate(value) ? null : ajv.errorsText(validate.errors);
}

/** A full DecisionRequest around a recording's kind and input (IDs don't take part in matching). */
export function requestFor(recording: RecordedDecision, n = 1): DecisionRequest {
  return {
    decision_id: `jev_${recording.recording_id.slice(4, 40)}_${n}`,
    request_id: "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d",
    kind: recording.request.kind,
    input: structuredClone(recording.request.input),
    deadline_ms: 4000,
    requested_at: "2027-01-12T17:05:00Z",
    synthetic: true
  } as DecisionRequest;
}
