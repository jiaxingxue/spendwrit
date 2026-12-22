/** Contract-schema checks for what the authority returns (ajv strict, the contracts' own setup). */
import { expect } from "vitest";
import type { SchemaName } from "@spendwrit/contracts";
import { describeErrors, sharedAjv, validatorFor } from "../../../packages/contracts/test/helpers.js";
import { doc, toIdRefs, type Json } from "../../../packages/contracts/test/openapi-helpers.js";

export function expectSchema(name: SchemaName, value: unknown): void {
  const validate = validatorFor(name);
  const ok = validate(value);
  expect(ok, `${name}: ${describeErrors(validate.errors)}`).toBe(true);
}

/** Validator for an OpenAPI component schema (CreateRequisitionBody, RequestQuotesBody). */
export function componentValidator(component: string) {
  const schema = toIdRefs(((doc.components as Json).schemas as Json)[component]) as object;
  return sharedAjv().compile(schema);
}
