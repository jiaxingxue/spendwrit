// /mcp on the Buyer Desk origin: the authority's MCP 2026-07-28 server (read-only tools
// check_purchase_authority, get_mandate, verify_receipt), forwarded like /api.
import { forward, type Context } from "../src/server/forward";

export const onRequest = (context: Context): Promise<Response> => forward(context);
