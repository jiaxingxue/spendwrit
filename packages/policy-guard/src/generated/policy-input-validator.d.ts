/** Precompiled ajv validator for contracts policy-input.json (see input-validator-codegen.ts). */
export interface PolicyInputValidationError {
  instancePath: string;
  keyword: string;
  message?: string;
}
export declare const validatePolicyInput: ((data: unknown) => boolean) & { errors?: PolicyInputValidationError[] | null };
