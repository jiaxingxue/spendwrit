# Golden fixtures

**All data here is synthetic.** Juniper Bakery Co. (14 staff) is fictional. Suppliers A, B and C, every person, organisation, card reference (`ic_SYNTHETIC_…`), authorization ID, key (`SYNTHETIC_…_NOT_A_KEY…`) and signature (`synthetic-signature-placeholder:…`) are placeholders. Nothing here is a real company, person, card, account or key, and no value is a real private key or a real signature. Sandbox only; no real money.

## Stories

- **Judge path.** A requester asks for 20 ergonomic chairs under $6,000 (`600000` USD minor units) by 30 January 2027. Suppliers A, B and C quote; Supplier A wins at $4,780.80 (`478080`) after one 4% volume counter-offer, so the manager approves. The supplier signs a UCP 2026-08-25 checkout, the authority issues an `ap2.checkout_mandate` and a single-use card reference, and the webhook approves.
- **Autonomous weekly flour reorder.** The owner signs an open mandate (OAuth RAR `authorization_details`) for Supplier C's bread flour, at most $200 a week, paid with a merchant-locked velocity card. The agent reorders without a human inside that envelope.

## Layout

| Path | What |
|---|---|
| `valid/<schema>/<case>.json` | Must validate against `schemas/<schema>.json`. `<def>--<case>.json` targets `schemas/<schema>.json#/$defs/<def>`. |
| `invalid/<schema>/<case>.json` | `{ description, expect: { keyword, instancePath }, instance }`. The instance must fail with that ajv keyword at that path. |
| `must-reject/mandates.json` | The frozen F2 must-reject file for closed mandates (17 cases). `detected_by: "schema"` cases fail the JSON Schemas; `"mandates-library"` cases are schema-valid and only WS2's verifier can reject them. Mandates are decoded views: WS2 re-signs them with throwaway test keys (for F2-15 and F2-16 it re-issues them with alg none and HS256, so the verifier sees the real attack). |

## Editing

The JSON files are generated from typed TypeScript so every fixture type-checks against `src/` (`satisfies`):

- `golden.ts` — valid fixtures, `invalid.ts` — invalid fixtures, `must-reject.ts` — F2 cases, `build.ts` — file map.
- After editing, regenerate: `SPENDWRIT_WRITE_FIXTURES=1 npx vitest run --project contracts fixtures-sync`.
- `test/fixtures-sync.test.ts` fails if a JSON file drifts from its source or a stray file appears.

Hashes (`checkout_hash`, `decision_digest`, receipt `hash`/`prev_hash`) are real SHA-256 values over the JCS form of the fixture data, so WS2 and WS3 can check bindings. Signatures are placeholders.
