// The buyer agent's Web Bot Auth key directory, which suppliers read to admit signed requests (sites/shared/keys.ts).
import { DIRECTORY_TYPE, keyFile, type KeyContext } from "../../../shared/keys";

const handler = keyFile("buyer", "AUTHORITY", DIRECTORY_TYPE);
export const onRequest = (context: KeyContext<"AUTHORITY">): Promise<Response> => handler(context);
