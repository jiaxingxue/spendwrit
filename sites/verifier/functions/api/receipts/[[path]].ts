// GET /api/receipts/* on the Verifier origin: forwarded read-only to the receipts service (sites/shared/forward.ts).
import { verifierForward, type OriginContext } from "../../../../shared/forward";

export const onRequest = (context: OriginContext): Promise<Response> => verifierForward(context);
