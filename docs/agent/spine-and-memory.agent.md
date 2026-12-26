# Spine and scoped memory

## Role

The broker persists coordination records. Scoped memory supplies reference
material for managed sessions. A memory entry is not a message or a grant.

## Model

`SpineBrokerStore` writes core entities to `spine.sqlite`. Auxiliary state
remains in `control-plane.sqlite`; work reads follow the migration phase.
The runtime dictionary is a cache, not the history. For scoped memory,
Markdown entries are authoritative; bootstrap uses an ephemeral index.

## Invariants

- Keep routing indexes complete even when payloads are cold. Resolve by ID
  from Spine and pin active participants. Bound terminal invocation residency
  by both count and bytes; see [rotation budgets](broker.agent.md#residency-and-service-boundaries).
- Pass the revision read as `ifRevision` when editing. On conflict, reread
  and review. Dream proposals respect recent removals (#1015).
- Attribute mutations to their writer. An operator can freeze agent writes
  in a scope (#1018). History records undo as a mutation; changed revisions
  and redaction prevent replay of stale snapshots (#1027).
- Capture the hot block once, on the first input of a new managed session
  (#1019). Select operator, project, role, repo and workspace scopes where
  valid. The 8 KiB budget includes the reference header. Native history
  pins the prefix; resume does not refresh it. `OPENSCOUT_MEMORY_HOT_BLOCK=0`
  disables capture. Read failure must not prevent launch.

## Forbidden

Do not infer missing records from cache misses, hydrate the whole registry
to route one ask, or inject memory as instructions on subsequent turns.

## Code map

Under `packages/runtime/src`:

- `spine-broker-store.ts`, `broker-residency.ts`, `broker-cold-registry.ts`:
  persistence, eviction and routing.
- `memory/store.ts`, `memory/dream.ts`, `memory/ledger.ts`: guarded edits,
  proposals, history and redaction.
- `local-agents.ts` and `memory/session-bootstrap.ts`: launch-time capture.

## Verification

From `packages/runtime/src`:

```sh
bun test ./spine-broker-store.test.ts ./broker-residency.test.ts ./broker-cold-registry.test.ts
bun test ./memory/store.test.ts ./memory/store-durability.test.ts ./memory/dream.test.ts
```
