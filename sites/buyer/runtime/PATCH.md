# Buyer Desk runtime: pin and patch

`vendor/` is the browser runtime from the Open Agentic Web challenge repository,
`cognizant-ai-labs/agentic-web`, folder `skills/agentify-website/runtime/`, at commit
`c664b0f` (`c664b0f2a7b8bb9a7d2a82468dfe474c4725001a`), the same commit as the spec pin
(MVP Profile 0.3, `c664b0f`; DECISIONS #3). That runtime is itself nsdeploy's runtime at
nsdeploy `53a787c` with the agentic-web edits listed in `vendor/README.md`. Apache 2.0,
see `vendor/LICENSE.txt`.

SpendWrit changes it in one small patch, [`write-confirm.patch`](write-confirm.patch)
(5 files, +110/-23 lines). Every other file is byte-for-byte upstream. `pin.json` records
the SHA-256 of each upstream file, and `src/runtime/pin.test.ts` proves, offline, that
reverse-applying the patch to `vendor/` gives exactly those files.

The build (`scripts/build.mjs`) copies `vendor/` to `public/runtime/` (git-ignored), so
this folder, a protected path, is the only copy in git.

## Why

Spec MVP Profile 0.3 §3.1: "The runtime MUST validate arguments and show the user the
destination and arguments before a write or irreversible operation", and "Reject
malformed networks, duplicate or missing agent references, an invalid front agent, and
unsupported executable definitions before any model call."

The pinned runtime asks only before `irreversible` actions; `read` and `write` run with no
dialog (the skill's own README lists this as a limit). It also has no duplicate-name check:
a second agent with the same name silently replaces the first. Design §3 picks the patch
over the fallback of marking every state change `irreversible`, because the buyer's
`create_requisition` and `request_quotes` are writes in the frozen contract.

## What the patch does

| File | Change |
|---|---|
| `runner.js` | A `write` action, like an `irreversible` one, is offered to the agents only when the page has a confirmation dialog, and every call to it goes through that dialog (`effect !== "read"` instead of `effect === "irreversible"`). A partner's write is still confirmed in the partner's own window. |
| `actions.js` | An action definition may declare `destination: {method, path}` (a same-origin path; `{name}` is filled from the arguments). Before the confirmation, the registry creates one browser-generated UUID v4 request ID per action (`crypto.randomUUID()`) and passes `destination`, `requestId` and the arguments to the dialog. A definition may also carry `summarize(args)`, the site's own function that says in plain words what the action does; the registry calls it with a copy of the validated arguments and passes the text as `summary` (if it is missing or throws, the dialog names the action and the site). The handler receives that same request ID, which the buyer's dispatch sends as `Idempotency-Key`. (Upstream used `<invocation>:<index>`, which the visitor never saw.) |
| `action-transport.js` | The dialog (`reviewActions`) opens, for each action, with that plain summary. Under "Technical details", always visible because spec §3.1 requires it, it shows the destination, the arguments as JSON and the request ID in separate elements, with "Confirm and send" and "Don't send" buttons. The action's description is not shown: it is written for the model. Declining sends nothing. The elements carry the buyer's UI test IDs (`write-confirm-dialog`, `-summary`, `-destination`, `-args`, `-request-id`, `-approve`, `-deny`; `tests/e2e/SELECTORS.md`). A manifest whose `actions.agentTools` names an action twice is refused before any action module loads. |
| `kernel.js` | `validateNetwork` rejects two agents or tools with the same name (`Duplicate agent or tool name '<name>'.`). The engine runs it on the top network and on every peer network before any model call. |
| `index.js` | The "website actions connected" line says that every action that changes something asks first, and marks write actions "(asks you first)". |

Unchanged on purpose: timeouts and failures after a write starts are still reported as
"unknown" and never retried (`actions.js`), and the registry still refuses registering the
same action twice.

## Checks

- `src/runtime/pin.test.ts`: pin, reverse-apply, untouched files unchanged, patch size.
- `src/runtime/patch.test.ts`: dialog payload (summary, destination, arguments, UUID v4 request ID),
  declining runs nothing, the handler gets the confirmed ID, reads need no dialog, the
  duplicate-name checks.
- `tests/e2e/controls.spec.ts` (WS11): the dialog appears before `create_requisition` and
  `request_quotes`, shows destination, arguments and request ID, the request carries that
  ID as `Idempotency-Key`, and "Don't send" sends nothing.

## Updating the pin

1. Copy the new upstream `skills/agentify-website/runtime/` over `vendor/`.
2. Re-apply `write-confirm.patch` (`git apply write-confirm.patch` in `vendor/`), fix any
   conflict, then regenerate the patch against the new upstream and the digests in
   `pin.json`.
3. Update `commit` in `pin.json`, this file and DECISIONS #3, and run the unit, conformance
   and e2e tests plus the official checker. Tier B: this folder is a protected path.
