// /.well-known/ucp (UCP 2026-08-25 business profile) on the Supplier C storefront origin: forwarded to the Supplier Kit Worker (sites/shared/forward.ts).
import { supplierForward, type OriginContext } from "../../../shared/forward";

export const onRequest = (context: OriginContext): Promise<Response> => supplierForward(context);
