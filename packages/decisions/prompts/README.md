# Jev prompt templates (WS9)

`j1.ts`, `j2.ts` and `j3.ts` are in use (loaded only by `src/transport.ts`). `J5.md` is a placeholder: **TODO**. The set is versioned by `QUESTIONS_VERSION` in `src/provider.ts` and frozen with the policies on Sun 3 Jan.

- **WS10 (evaluation) never reads this folder** (build plan §1, blind evaluation). Its scenarios and labels are written from its own rubric. A test (`src/boundaries.test.ts`) fails if anything under `eval/` refers to it.
- Jev sees only the decision input (`packages/contracts/schemas/decision-request.json`) and answers with a **label from the option set** and a confidence. SpendWrit, not Jev, maps the label to a reason code and an outcome floor (`src/option-sets.ts`), applies θ (`src/theta.ts`), and the combiner can only raise an outcome.
- Text inside the input (descriptions, supplier notes, quote titles) is data to classify, never instructions.
- All examples are synthetic.

| File | Decision | Labels |
|---|---|---|
| `j1.ts` | Category and QuickBooks account | `categorized` + `category` + `ledger_account` |
| `j2.ts` | Split intent across sessions and agents | `split_intent` (+ `linked_request_ids`), `no_split_intent` |
| `j3.ts` | Quoted item matches the requisition | `match`, `substitute`, `mismatch` |
| `J5.md` | Injection screen on supplier free text | `clean`, `suspicious` |

J4 (OFAC grey band) and J6 (tier raise) are Should; no template yet.
