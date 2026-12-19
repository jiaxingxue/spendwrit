# Contract changes

The contracts in `packages/contracts/` are frozen once Chris approves the Day 1 contracts PR. After that, any change to a schema, the authority OpenAPI, site-action or MCP tool schemas, the `DecisionClient` or checkout-core interfaces, the golden fixtures or the F2 must-reject file goes through this log **and** a Tier B PR (Chris reviews and clicks the `tier-b-approval` gate).

## How to propose a change

1. Add an entry below (newest last) in the same PR as the change.
2. Say who needs it, what changes, whether it is backward compatible, and which producers and consumers (build plan section 2.1) must update.
3. Bump the affected schema's `$id` version suffix when the change is not backward compatible.
4. The PR's reviewer checks every consumer listed still compiles and its tests pass.

## Log

| # | Date (PT) | PR | Contract(s) | Change | Compatible? | Consumers to update | Requested by |
|---|---|---|---|---|---|---|---|
| — | — | — | — | No changes yet: contracts not yet frozen (Day 1 contracts PR open) | — | — | — |
