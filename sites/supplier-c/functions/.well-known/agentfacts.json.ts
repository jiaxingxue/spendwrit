// /.well-known/agentfacts.json (signed AgentFacts) on the Supplier C storefront origin: forwarded to the Supplier Kit Worker (sites/shared/forward.ts).
import { supplierForward, type OriginContext } from "../../../shared/forward";

export const onRequest = (context: OriginContext): Promise<Response> => supplierForward(context);
