# Scout Runtime v2 Kernel Invariants

Twelve hard invariants enforced mechanically by `scripts/check-v2-boundaries.ts`, `packages/core/src/core.test.ts`, `packages/mesh/src/mesh.test.ts`, and `packages/adapters/src/adapters.test.ts`.

| ID | Invariant | Mechanical Gate / Contract Test |
| --- | --- | --- |
| **I1** | **Zero concrete names in core:** `@openscout/core` never imports legacy runtime, adapters, mesh, or agent-sessions, and never names a harness, transport, mesh route, or external surface. | `scripts/check-v2-boundaries.ts` |
| **I2** | **Single physical identity:** `UNIQUE(harness, native_id)` on `sessions` + single-writer lockfile on `ScoutStore` make split-brain owner rows unrepresentable. | `store.ts` schema + `core.test.ts` (`I10/I11`) |
| **I3** | **Exact-once idempotent dispatch:** Concurrent dispatches sharing `(senderId, requestId)` coalesce in-process and reserve atomically in SQLite; `adapter.send()` is never called twice, and payload hash mismatches fail with `invalid_request`. | `core.test.ts` (`I1/I2/I3`) |
| **I4** | **Retryable pre-send failures re-arm cleanly:** A flight that failed before crossing the wire (`accepted_at IS NULL`) re-arms to `reserved` when retried with the same `(senderId, requestId)`. | `core.test.ts` (`I4`) |
| **I5** | **Reserve before wire, accept then stream:** Every write transitions `reserved -> dispatched` inside `beforeWrite()` BEFORE bytes leave, returns `running` on acceptance, and streams `bound | accepted | delta | waiting | ended` asynchronously. | `core.test.ts` (`I6`) + `scripts/live-smoke.ts` |
| **I6** | **Crash recovery never resends blindly:** On boot, `recoverOnBoot(ownerEpoch)` moves orphaned `reserved -> failed`, orphaned `dispatched/running/waiting -> uncertain`, open gates `-> expired`, and `live` sessions `-> idle`. | `core.test.ts` (`I10/I11`) |
| **I7** | **Branching never mutates parents:** `fork` and `new` on an existing session always mint a new child `Session` row (`forked_from = parent.id`); the parent's `native_id` is never overwritten. | `core.test.ts` (`I7`) |
| **I8** | **Read-only inspection:** `inspect()` and all `SessionResolver` implementations never write rows to SQLite; `HarnessDiskResolver` requires verified disk/live evidence. | `core.test.ts` (`I8/I9`) + `adapters.test.ts` |
| **I9** | **Fail closed, speak literally:** Probe errors return `surface_unavailable` (never "cold"); unknown activity returns `activity_unknown` (never "idle"); external live PIDs block cold resume with `live_session_not_attachable`; 2+ live surfaces return `multiple_surfaces` with choices; harness mismatches return `harness_mismatch` (never `ambiguous_harness`). | `core.test.ts` (`I8/I9`) + `adapters.test.ts` |
| **I10** | **Tighten-only policy:** Per-request policy overrides may only tighten `sandbox`, `allowedPaths`, `maxTurns`, `maxCostUsd`, and `autoApproveTools`; unknown sandbox profiles and corrupt `policy_json` fail closed. | `core.test.ts` (`I10/I11`) |
| **I11** | **Explicit SQL & bounded reads:** `@openscout/core` never executes `SELECT *` and bounds every list query; durable `changes` + SSE `Last-Event-ID` replace mirror SQLite DBs. | `scripts/check-v2-boundaries.ts` + `core.test.ts` (`I12`) |
| **I12** | **Asymmetric mesh auth & loop safety:** Cross-host calls use Ed25519 signatures bound to `(nodeId, destinationNodeId, method, path, query, timestamp, nonce, body)`, enforce a pre-boot replay floor, reject hop loops, qualify forwarded `senderId` with the verified peer node, and never expose secrets on `/v2/peers`. | `mesh.test.ts` |
