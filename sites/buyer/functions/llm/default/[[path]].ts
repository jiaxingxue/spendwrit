// /llm/default/* on the Buyer Desk origin: the site-funded default model (see ../lib/handler.ts).
// There is no /llm/byok: a visitor's own key goes from the browser straight to their router.
import { handleDefault, type LlmContext } from "../lib/handler";

export const onRequest = (context: LlmContext): Promise<Response> => handleDefault(context);
