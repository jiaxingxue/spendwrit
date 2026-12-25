// /.well-known/jwks.json: the authority's public mandate, receipt and approval keys (sites/shared/keys.ts).
import { JWKS_TYPE, keyFile, type KeyContext } from "../../../shared/keys";

const handler = keyFile("buyer", "AUTHORITY", JWKS_TYPE);
export const onRequest = (context: KeyContext<"AUTHORITY">): Promise<Response> => handler(context);
