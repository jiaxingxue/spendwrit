/** Thrown for any input the engine refuses. WS4 must treat a throw as "not approved". */
export class PolicyInputError extends Error {
  override name = "PolicyInputError";
}
