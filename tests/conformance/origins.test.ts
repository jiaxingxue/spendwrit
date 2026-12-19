// Public-file and network conformance per origin (MVP Profile 0.3 §2 to §4; design §2.2, §3).
// Gated by tests/support/origins.ts (DECISIONS #5): an origin that is not built is skipped
// with the reason in the group name; once it exists every test here must pass.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORIGINS, resolveOrigin, startTarget, type OriginName } from "../support/origins";
import * as c from "../support/checks";

for (const origin of ORIGINS) {
  const target = resolveOrigin(origin);
  const label = target.mode === "absent" ? `${origin} (skipped: ${target.reason})` : `${origin} (${target.mode})`;
  describe.skipIf(target.mode === "absent")(label, () => {
    let site: c.Site;
    let close = async () => {};
    beforeAll(async () => {
      const t = await startTarget(target);
      close = t.close;
      site = await c.loadSite(origin as OriginName, t.url, target.mode === "local" ? target.dir : undefined);
    });
    afterAll(() => close());

    it("§3.3 agent-manifest.json: HTTPS, networks[] name/front_man/hocon, llm_router, allowed_peers, peer_policy closed, actions block", () =>
      expect(c.checkManifest(site)).toEqual([]));
    it("design §3 Files row: no actions.json anywhere (actions live in the manifest)", async () =>
      expect(await c.checkNoActionsJson(site)).toEqual([]));
    it("§2, §2.2, §3.1 resolved network JSON follows the Neuro SAN data model (front agent first, unique names, references exist, no class tools, no includes)", () =>
      expect(c.checkNetworks(site)).toEqual([]));
    it("§3.3 links.json is the publisher's peer-network link map", () => expect(c.checkLinks(site)).toEqual([]));
    it("design §2.2 network name identical in file name, manifest, URL and links.json", () => expect(c.checkNames(site)).toEqual([]));
    it("design §3 Every origin row: action bridge page is served", async () => expect(await c.checkBridge(site)).toEqual([]));
    it("§3.3, §3.4 Access-Control-Allow-Origin: * on public agent files only, never on HTML or /api", async () =>
      expect(await c.checkCors(site)).toEqual([]));
    it("§4 threat boundary, design §4: strict CSP on HTML with no third-party script sources", async () =>
      expect(await c.checkCsp(site)).toEqual([]));

    if (origin === "buyer") {
      it("design §2.2 network spendwrit_buyer: front_desk + requisition_agent, quote_collector, policy_explainer, receipt_explainer", () =>
        expect(c.checkBuyerNetwork(site)).toEqual([]));
      it("design §2.2 agent instructions hold no dollar amounts, limits or approver identities", () =>
        expect(c.checkInstructions(site)).toEqual([]));
      it("design §3 Site actions row: manifest actions equal packages/contracts/site-actions/buyer-actions.json", () =>
        expect(c.checkBuyerActions(site)).toEqual([]));
      it("design §3 Default inference/BYOK/Peers rows: same-origin /llm/default, publisher_funded, third-party byok_router, allowed_peers = suppliers (+ verifier)", () =>
        expect(c.checkBuyerRouterAndPeers(site)).toEqual([]));
    }
    if (origin === "supplier-b") {
      it("design §3 BYOK row, §4 router-only disclosure: Supplier B's manifest names a foreign router", () =>
        expect(c.checkForeignRouter(site)).toEqual([]));
    }
  });
}
