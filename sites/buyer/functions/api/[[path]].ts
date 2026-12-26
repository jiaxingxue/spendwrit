// /api/* on the Buyer Desk origin: forwarded to the authority Worker (see src/server/forward.ts).
import { forward, type Context } from "../../src/server/forward";

export const onRequest = (context: Context): Promise<Response> => forward(context);
