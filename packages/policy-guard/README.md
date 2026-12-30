# @spendwrit/policy-guard (WS1)

Deterministic purchase policy for the authority service. It takes a `PolicyInput` (schema fields only), returns a `PolicyOutcome` (`packages/contracts`, schemas `policy-input.json` and `policy-outcome.json`), and implements the contracts' `PolicyEngine`. It makes no network calls, calls no LLM and reads no clock (`evaluated_at` comes from the input). It runs on the server only and is never bundled for the browser (`src/server-only.test.ts` fails if any `sites/*` package depends on or imports it or cedar-wasm). All sample data is synthetic.

- **Cedar** (`src/cedar/policies.ts`, rendered to `cedar/policies.cedar` + `cedar/schema.cedarschema`) holds the authorization-shaped rules: the DoA tiers, separation of duties, verified vendor, OFAC match and the kill switch. The Worker evaluates them with `@cedar-policy/cedar-wasm` 4.16.0.
- **TypeScript** (`src/rules.ts`, `src/split.ts`) handles aggregation, split detection and arithmetic.
- **Strictest wins** on the lattice `APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK`. Each code's level comes from the reason-code catalogue, and any Cedar deny is `BLOCK`.

## Rules → reason codes → Cedar policy ids

| Rule (design §4, Juniper Bakery default) | Reason codes (level) | Where |
|---|---|---|
| Kill switch | `KILL_SWITCH_ACTIVE` (BLOCK) | Cedar `kill-switch` |
| DoA: staff ≤ $500, manager ≤ $5,000, owner above (not at the autonomous stage) | `DOA_WITHIN_STAFF_LIMIT` (APPROVE), `DOA_NEEDS_MANAGER`, `DOA_NEEDS_OWNER` | Cedar `doa-staff`, `doa-manager`, `doa-owner` |
| Open mandate envelope (autonomous): per-order and period caps | `OPEN_MANDATE_WITHIN_ENVELOPE` (APPROVE), `OPEN_MANDATE_OUTSIDE_ENVELOPE` (NEEDS_OWNER) | TS; Cedar `open-mandate-path` is the permit |
| Three quotes above $2,500 (on the aggregate total) | `QUOTES_THREE_REQUIRED` (info, precheck), `QUOTES_INSUFFICIENT` (BLOCK, award and later) | TS |
| Verified vendor (from award on, a payee must be present) | `VENDOR_VERIFIED` (info), `VENDOR_UNVERIFIED` (BLOCK), `VENDOR_AGENTFACTS_INVALID` (BLOCK) | Cedar `vendor-unverified`, `vendor-agentfacts-invalid`; info code in TS |
| OFAC snapshot result | `OFAC_CLEAR` (info), `OFAC_GREY_BAND` and `OFAC_LIST_UNAVAILABLE` (ESCALATE_REVIEW), `OFAC_MATCH` (BLOCK) | Cedar `ofac-match`; others in TS |
| Separation of duties: requester ≠ approver ≠ receiver (a solo owner is exempt in solo mode) | `SOD_SELF_APPROVAL`, `SOD_RECEIVER_CONFLICT` (BLOCK) | Cedar `sod-self-approval`, `sod-receiver-conflict` |
| Aggregated split: per org, payee and category, across sessions, agents and requesters, 14 days; the aggregate crosses a DoA tier or the quote threshold that the single request doesn't | `SPLIT_AGGREGATED` (BLOCK) + `linked_request_ids` | TS (`split.ts`) |
| Payee or bank-detail change | `PAYEE_CHANGE_HOLD` (ESCALATE_REVIEW) until confirmed out of band; a passkey step-up either way | TS |
| Price reasonableness: unit price inside the reference band (inclusive) | `PRICE_REASONABLE` (info), `PRICE_UNREASONABLE` (ESCALATE_REVIEW) | TS |
| Re-confirm if the price rises after approval (at `reconfirm`, a missing approved amount counts as a rise) | `PRICE_RISE_RECONFIRM` (NEEDS_MANAGER) | TS |
| Budget: exceeded blocks; more than ½ of the remaining budget steps up | `BUDGET_WITHIN` (info), `BUDGET_STEP_UP` (NEEDS_OWNER), `BUDGET_EXCEEDED` (BLOCK) | TS |
| Solo mode, when approval is needed | `SOLO_COOLING_OFF` (NEEDS_OWNER) | TS |
| Passkey step-up after precheck, unless blocked: owner tier, budget step-up, outside the open mandate, solo mode, payee change | `STEP_UP_PASSKEY_REQUIRED` (NEEDS_OWNER), `step_up_required: true` | TS |

Reason codes are ordered strictest first, then in the rule order above, with informational codes last. `required_approver_role` follows from the outcome: none, manager, owner, reviewer, none. `rules_outcome` = `outcome`, and `jev_outcome` is absent: WS4 combines the outcome with Jev through WS9's `Strictest`. `versions.model_version` is `"none"`.

Precheck is provisional (decision 15). It runs on the cap, for example $6,000 → `NEEDS_OWNER`, and asks for no step-up. The award stage on the awarded total ($4,780.80 with three quotes → `NEEDS_MANAGER`) is final.

## Config (data, never in agent instructions)

`JUNIPER_BAKERY_POLICY` (`src/config.ts`): `policy-1.0.0`, `org_juniper_bakery`, USD, staff 50 000, manager 500 000, quote threshold 250 000 (3 quotes), window 14 days, step-up share 1/2. All amounts are integer minor units. Cedar reads the DoA limits from the `Org` entity, so the policies contain no amounts.

The engine **throws** `PolicyInputError` in these cases: input that fails `policy-input.json` (unknown `stage`, `payee.ofac` or role, a bad ID or timestamp pattern, a missing or non-boolean flag, an extra member), another org, another policy version, any currency other than the config's, a non-integer or negative amount, an aggregate or open-mandate period overflow, or the `approval` stage with no `approver` (separation of duties cannot be checked). It also throws on any Cedar error; the TS fallback throws, as Cedar does, when a context flag such as `kill_switch_active` is missing or not a boolean. WS4 must treat a throw as "not approved".

Schema validation uses ajv (draft 2020-12, strict, ajv-formats), as `packages/contracts` does, but precompiled: the Worker forbids `new Function`, so `src/generated/policy-input-validator.js` is ajv standalone output with no eval. A test fails if it drifts from the contract; regenerate with `SPENDWRIT_WRITE_VALIDATOR=1 npx vitest run --project unit packages/policy-guard/src/input-validator.test.ts`.

## How WS4 calls it

```ts
import { aggregateHistory, createPolicyEngine } from "@spendwrit/policy-guard";
import { cedarWasmAuthorizer } from "@spendwrit/policy-guard/cedar-wasm-worker"; // Worker only; WASM init + warm-up at module scope

const engine = createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion: env.RUNTIME_VERSION });

const history = aggregateHistory(earlierRequests, { request_id, org_id, category, merchant_id, evaluated_at }, JUNIPER_BAKERY_POLICY);
const outcome = await engine.evaluate({ ...schemaFields, history }); // PolicyOutcome with decision_digest (JCS + SHA-256)
```

`earlierRequests` are the org's earlier requests (`SpendRecord`: id, org, category, payee if known, amount, created_at). Pass everything WS4 has: the aggregator does the filtering. It keeps the same org and category, the same payee (or any payee while either side's payee is unknown), and created_at no earlier than evaluated_at − 14 days (inclusive). Records dated after evaluated_at (clock skew, future-dated) are counted, not dropped. Timestamps must be strict RFC 3339 UTC (`…Z`); anything else throws. Requester, agent and session never narrow it.

Limits: at the `autonomous` stage the open-mandate envelope (`period_spent`) is the only aggregation; split and quote aggregation are not applied, so non-mandate spend with the same payee is not added to a mandate purchase. The Worker needs wrangler's default `.wasm` rule (CompiledWasm). The fallback is `tsCedarAuthorizer` from the main entry, with the same decisions. In Node, tests use `@spendwrit/policy-guard/cedar-wasm-node`.

## Tests and bench

`npx vitest run --project unit` covers:

- every rule case with both evaluators and exact codes;
- Cedar strict validation, with Cedar as the oracle for the TS fallback (golden fixtures, rule cases, 2,000 generated inputs);
- fast-check properties for the split aggregator (order, monotonicity, the 14-day boundary, keys) and for strictest-wins and "riskier input never lowers the outcome";
- the contract golden fixtures and the judge path;
- coverage by reason code;
- ajv validation of every outcome against `policy-outcome.json`, and refusal of schema-invalid input;
- the server-only guard.

The S1 CPU numbers and the recommendation are in [BENCH.md](BENCH.md).
