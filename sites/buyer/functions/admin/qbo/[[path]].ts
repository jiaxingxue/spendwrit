// /admin/qbo/connect and /admin/qbo/callback: connecting the QuickBooks sandbox company, once. The
// authority answers both, and refuses any company but the one it is set up for. GET only.
import { forward, type Context } from "../../../src/server/forward";

export const onRequestGet = (context: Context): Promise<Response> => forward(context);
