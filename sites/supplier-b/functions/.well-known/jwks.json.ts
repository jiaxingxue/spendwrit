// /.well-known/jwks.json: Supplier B's public quote-signing key (sites/shared/keys.ts).
import { JWKS_TYPE, keyFile, type KeyContext } from "../../../shared/keys";

const handler = keyFile("supplier-b", "SUPPLIER_KIT", JWKS_TYPE);
export const onRequest = (context: KeyContext<"SUPPLIER_KIT">): Promise<Response> => handler(context);
