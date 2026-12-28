<!-- One deliverable per PR. Fill every field; delete nothing. -->

## Tier (required)

<!-- Pick exactly one. A: agents may merge once every condition in DECISIONS.md D31 is true (no protected path, no new dependency, <= 1,500 changed lines excluding fixtures and lockfiles).
     B: Chris reviews (protected path, new dependency, a package.json scripts/workspaces/overrides change, a lockfile that adds a package or changes a source or integrity, a migration that does more than add, or the `tier-b` label).
     C: Chris only (CI workflows, rulesets, CODEOWNERS, deploy configuration, secret handling). -->

Tier: <!-- A / B / C -->

## Workstream

WS: <!-- e.g. WS6 Supplier Kit -->
Brief / issue: <!-- link -->

## What changed and why

<!-- Two or three sentences. -->

## Contracts touched?

- [ ] No
- [ ] Yes: `docs/CONTRACT_CHANGES.md` entry added

## Protected paths touched?

- [ ] No
- [ ] Yes (list them; `tier-b-approval` will wait for Chris):

## New dependencies?

- [ ] No
- [ ] Yes (name, version, why; Tier B):

## Tests

<!-- Which tests prove this works (unit / contracts / conformance / e2e / eval). Red-first tests now green? -->

## Reviewer verdict

<!-- Link to the fresh-context reviewer's comment (verdict + checklist). Tier B: also the security reviewer's. -->

## Merge-rule checklist

- [ ] All required checks green (`lint`, `typecheck`, `unit`, `contracts`, `mandate-must-reject`, `conformance`, `e2e-preview`, `eval-gate`, `secret-scan`, `dependency-review`, `codeql`, `size-check`, `tier-b-approval`)
- [ ] Separate reviewer subagent passed it (link above)
- [ ] Tier A only: no protected path, no new dependency, no package.json scripts/workspaces/overrides change, no new or re-sourced lockfile package, no migration that does more than add, <= 1,500 changed lines (fixtures and lockfiles excluded)
- [ ] Tier A only: no test, check or safety rule removed or weakened; a change to buying or approvals was tried on the preview (say what was tried)
- [ ] Tier B: Chris approved the `tier-b` environment; auto-merge NOT enabled by an agent
- [ ] Tier C: Chris merges by hand
- [ ] No secrets, keys or real personal data in the diff (synthetic data only)
- [ ] `docs/STATUS.md` updated if this changes what's done or blocked
