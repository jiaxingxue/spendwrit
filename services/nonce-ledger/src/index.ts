/**
 * Hosts the NonceLedger Durable Object: which closed-mandate nonces are used up (packages/mandates).
 * The authority writes it and the Supplier Kits read it, through script_name bindings.
 *
 * It is a Worker of its own because Cloudflare refuses any later version of a Worker that no longer
 * exports a class with live objects. The preview authority is shared by every PR, so hosting the
 * class there would stop the previews of each branch that doesn't have it.
 */
export { NonceLedger } from "@spendwrit/mandates";

/** Nothing calls the Worker itself: it has no route. */
export default {
  fetch: (): Response => new Response(null, { status: 404 })
};
