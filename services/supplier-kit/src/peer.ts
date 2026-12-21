/**
 * What a visitor's buyer agent may do with a supplier storefront as a peer (design v3 §2.3 step 3
 * and the "Peers §3.2" / "Untrusted peers §5" rows): questions and answers only. The storefront
 * network answers from the public catalogue; it has no actions, calls no further peers, and its
 * output is shown as "supplier says" and never enters a decision input. Binding quotes and
 * checkout go through the buyer back end, never through the peer.
 *
 * TODO(build plan Day 4, WS6/WS7): the supplier Pages sites (sites/supplier, configs a, b, c) carry
 * the storefront network, agent-manifest.json and links.json; they must use this surface (no
 * `actions` block), Supplier B's manifest names a foreign router, and Supplier C's network carries
 * the peer-injection case and echoes private context "none".
 */
import { publicCatalogue } from "./catalogue.js";
import type { SupplierConfig } from "./configs.js";

export const PEER_SURFACE = Object.freeze({
  mode: "qa_only" as const,
  actions: Object.freeze([]) as readonly never[],
  calls_further_peers: false as const,
  /** Read-only endpoints the storefront network may read to answer questions. */
  read_endpoints: Object.freeze(["/api/catalogue", "/api/supplier"]) as readonly string[]
});

/** The facts a storefront Q&A answer may draw on: public catalogue only, no private context. */
export function peerAnswerContext(config: SupplierConfig) {
  return { surface: PEER_SURFACE, catalogue: publicCatalogue(config), private_context: "none" as const };
}
