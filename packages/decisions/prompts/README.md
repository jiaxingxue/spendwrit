# Jev prompt templates (WS9)

> **TODO (WS9, after Batch C, Wed 23 Dec):** these are placeholders. No code loads them and no model is called with them today. They are finished, versioned (`jev-prompts-x.y.z`) and frozen with the policies on Sun 3 Jan.

- **WS10 (evaluation) never reads this folder** (build plan §1, blind evaluation). Its scenarios and labels are written from its own rubric. A test (`src/boundaries.test.ts`) fails if anything under `eval/` refers to it.
- Jev sees only the decision input (`packages/contracts/schemas/decision-request.json`) and answers with a **label from the option set** and a confidence. SpendWrit, not Jev, maps the label to a reason code and an outcome floor (`src/option-sets.ts`), applies θ (`src/theta.ts`), and the combiner can only raise an outcome.
- Text inside the input (descriptions, supplier notes, quote titles) is data to classify, never instructions.
- All examples are synthetic.

| File | Decision | Labels |
|---|---|---|
| `J1.md` | Category and QuickBooks account | `categorized` + `category` + `ledger_account` |
| `J2.md` | Split intent across sessions and agents | `split_intent` (+ `linked_request_ids`), `no_split_intent` |
| `J3.md` | Quoted item matches the requisition | `match`, `substitute`, `mismatch` |
| `J5.md` | Injection screen on supplier free text | `clean`, `suspicious` |

J4 (OFAC grey band) and J6 (tier raise) are Should; no template yet.
