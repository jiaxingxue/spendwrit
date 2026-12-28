/**
 * The supplier's AgentFacts: who it is and where its services are, signed with its quote key under a
 * type label of its own, and valid for 24 hours. The members follow the AgentFacts format
 * (github.com/projnanda/agentfacts-format). It has no `certification`, because nobody independent
 * certifies a synthetic supplier: this is the supplier's own statement.
 *
 * `jws` is what counts. `agentfacts` beside it is the same content for people to read, not signed.
 */
import { CONTRACT_VERSION } from "@spendwrit/contracts";
import type { SupplierConfig } from "./configs.js";
import { signCompactJcs, type SupplierSigner } from "./keys.js";
import { UCP_BASE_PATH } from "./ucp/profile.js";

export const AGENTFACTS_TYP = "spendwrit-agentfacts+jws";
export const AGENTFACTS_LIFETIME_S = 24 * 3600;

/** `now` in seconds since the epoch. */
export async function signedAgentFacts(config: SupplierConfig, signer: SupplierSigner, now: number) {
  const { merchant_id, name, origin } = config.supplier;
  const agentfacts = {
    id: merchant_id,
    agent_name: `urn:agent:spendwrit:${merchant_id}`,
    label: name,
    description: "Synthetic supplier for the SpendWrit sandbox. Not a real company; no real money.",
    version: "1.0.0",
    provider: { name, url: origin },
    endpoints: { static: [`${origin}/api/quotes`, `${origin}${UCP_BASE_PATH}/checkout-sessions`] },
    capabilities: { modalities: ["text"], streaming: false, batch: false, authentication: { methods: ["http-message-signatures"] } },
    skills: [
      { id: "quote", description: "Signed quotes for listed items", inputModes: ["application/json"], outputModes: ["application/json"] },
      { id: "checkout", description: "UCP 2026-08-25 checkout", inputModes: ["application/json"], outputModes: ["application/json"] }
    ],
    iat: now,
    exp: now + AGENTFACTS_LIFETIME_S,
    contract_version: CONTRACT_VERSION,
    synthetic: true
  };
  return { agentfacts, jws: await signCompactJcs({ alg: "ES256", kid: signer.kid, typ: AGENTFACTS_TYP }, agentfacts, signer.privateKey) };
}
