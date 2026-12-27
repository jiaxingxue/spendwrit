# @spendwrit/decisions (WS9)

The Jev decision layer for the authority service: the `DecisionClient` implementations, the option sets for J1, J2, J3 and J5, θ (theta) config, recorded-decision replay and the stricter-only combiner. It runs on the server only. **Jev can only make an outcome stricter, and it is never in the payment authorization path**: the 2-second webhook re-checks the mandate and never calls Jev (design §4). All sample data is synthetic.

Status: J1, J2 and J3 can call the outside decision service, since their live tests passed on 27 Dec. Production has them on, previews off (`JEV_MODE`, see `services/authority/README.md`). J5 isn't connected.

## Prompts are in their own folder, and WS10 never reads them

The prompt templates live only in [`prompts/`](prompts/README.md). J1's, J2's and J3's are in use (`j1.ts` to `j3.ts`); J5's is a placeholder marked TODO. **WS10 (evaluation) must never read `packages/decisions/prompts/`** (build plan §1, blind evaluation), and `src/boundaries.test.ts` fails if anything under `eval/` refers to it. Everything else in this package is ordinary code that reviewers, WS4 and WS10 may read.

## What is here

| Path | What |
|---|---|
| `combiner/` | **Protected path** (`packages/decisions/combiner*`, Tier B). `strictest` (the contracts' `Strictest`) and `combine()`: final = strictest(rules, Jev). Property tests in `combiner/combiner.test.ts`. |
| `src/jev-client.ts` | `createJevClient()`: the live client. Transport injected; without one → unavailable. Applies the request's `deadline_ms`; a timeout, error or unusable answer → unavailable. J4 and J6 (Should) → unavailable. |
| `src/transport.ts` | The live call, and the only code here that calls out. Reserves the cost first, makes one try, and refuses any reply that isn't from the pinned model. |
| `src/provider.ts` | The service's name, address, pinned model and price, in one place. |
| `src/replay-client.ts` | `createReplayClient()`: the mock client, driven by recorded decisions. Looks a recording up by kind and input (canonical JSON), so IDs don't matter. No recording → unavailable. Used in tests, and on previews with `JEV_MODE = "recorded"`. |
| `src/interpret.ts` | Turns a raw Jev answer (label + confidence, plus category/account for J1 and linked requests for J2) into a contract `DecisionResponse`. Shared by both clients. |
| `src/option-sets.ts` | J1, J2, J3, J5 labels → reason code → floor (from the reason-code catalogue). Data only. |
| `src/theta.ts` | θ per kind, the daily escalation budget and the batching switch. Provisional values until Day 13. |
| `fixtures/recorded/` | Recorded decisions (hand-written synthetic data until Jev is live), one JSON file each, with the expected interpretation for tests. |
| `prompts/` | Prompt templates (TODO). See above. |

## Rules it enforces

- **Lattice** `APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK`. `combine()` returns at least the rules outcome and at least every Jev floor. It never lowers an outcome, the order of the decisions doesn't matter, and repeating a decision changes nothing.
- **Jev answers a label, SpendWrit decides what it means.** Jev's own floor, reason code or any extra field is ignored by the clients. The label maps to a reason code and its catalogue level: J2 `split_intent` → `SPLIT_DISGUISED_J2` (NEEDS_OWNER, DECISIONS 16); J3 `substitute`/`mismatch` → BLOCK (the quote is excluded); J1, J2 `no_split_intent`, J3 `match` and J5 add no floor. J5 `suspicious` → `J5_INJECTION_QUARANTINED`: the text stays quarantined (`quarantine_free_text`) and schema fields decide.
- **θ**: on a safety decision (J2 to J6) a confidence below θ raises the floor to at least ESCALATE_REVIEW and adds `JEV_LOW_CONFIDENCE`. J1 is not a safety decision: below θ it is no answer at all, so it counts as unavailable and a person approves. A low-confidence answer whose label already asks for more (e.g. a low-confidence `mismatch`, BLOCK) keeps the higher floor, since the combiner never lowers. A θ config can't switch low-confidence review off for a safety kind: the safety kinds are fixed in code (`SAFETY_KINDS`). `combine()` takes θ only from its θ config (default `DEFAULT_THETA`) and ignores the `threshold` a decision carries, so a hand-built decision can't lower its own bar.
- **Jev unavailable → human review**: unavailable, timed out, malformed, an unknown label, a reason code that isn't a Jev code, or an expected kind with no answer → at least NEEDS_MANAGER (`JEV_UNAVAILABLE`); with strict-owner on → BLOCK (`JEV_UNAVAILABLE_STRICT_OWNER`). Any valid level an unusable answer still names only raises that. J5 missing or unsure also keeps the free text quarantined.
- The combiner throws on a rules outcome that isn't a lattice level; WS4 must treat a throw as "not approved".

## How WS4 calls it

```ts
import { combine, createJevClient, createReplayClient, RECORDED_DECISIONS } from "@spendwrit/decisions";

// services/authority/src/decision-service.ts picks the client; src/decisions.ts applies the answers.
const jev = live ? createJevClient({ transport, strictOwner }) : createReplayClient({ recordings: RECORDED_DECISIONS, strictOwner });
const decisions = await Promise.all(requests.map((r) => jev.decide(r))); // pre-check: J1, J2; quotes: J3, J5
const result = combine({ rules: policyOutcome.rules_outcome, decisions, expectedKinds: ["J1", "J2"], strictOwner: input.flags.strict_owner });
// PolicyOutcome.outcome = result.outcome; jev_outcome = result.jev_outcome; append result.reason_codes.
```

Never call it from `services/authority/payments` or the sim-acquirer.

## Tests

`npx vitest run --project unit packages/decisions` (no network):

- `combiner/combiner.test.ts`: fast-check properties (500 runs each): never lowers (at least rules and every floor, adding a decision, a stricter rules outcome, strict-owner), order-independent (any permutation), idempotent (duplicates, fixpoint), unavailable/malformed/missing → NEEDS_MANAGER or BLOCK, low confidence → ESCALATE_REVIEW; plus design §4 examples.
- `src/fixtures.test.ts`: every recording per decision type (J1, J2, J3, J5) replays to a schema-valid response with the expected label, floor and reason code, combines correctly with every rules outcome, and the contracts' golden decision fixtures replay consistently.
- `src/clients.test.ts`: the live shell (no transport, deadline, errors, unusable answers, J4/J6), the replay client and θ validation.
- `src/boundaries.test.ts`: payments, sim-acquirer, mandates and sites never import this package; `eval/` never refers to the prompts; only `transport.ts` loads a question or calls `fetch`.
- `src/transport.test.ts`: the live call against a stand-in: what is sent, every failure, the cost reservation.

## Not done yet

- J5: question and connection.
- θ chosen on WS10's calibration split under the daily approval budget: Day 13 (Wed 30 Dec).
- J4 and J6 (Should): option sets and prompts.
