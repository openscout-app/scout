# Upstream Harness Sync (`tools/harness-sync`)

Low-cost, repeatable cadence (weekly / bi-weekly / monthly) to extract harness interaction fixes, CLI flags, `.jsonl`/compaction quirks, and steer/resume patterns from **`pingdotgg/t3code`** and **`stablyai/orca`** into OpenScout's existing Classic Sessions adapters and tail sources—without rewriting or breaking Classic `/sessions`.

## 3-Step Repeatable Loop

1. **Deterministic Extract (zero LLM tokens, ~3s):**
   ```bash
   bun tools/harness-sync/extract.ts --since-days 14 --out /tmp/scout-harness-delta
   ```
   Once cursors are pinned (`--advance`), subsequent runs automatically compare `lastSyncedSha...main` over only the curated harness paths in `manifest.json` (filtering out ~90% of upstream UI/mobile/cloud churn).

2. **Short Focused Agentic Triage (1 short session):**
   Read `/tmp/scout-harness-delta/delta.md` (and specific hunks in `delta.json`) side-by-side with the mapped Scout files (`packages/agent-sessions/src/adapters/*`, `packages/runtime/src/tail/*`, `packages/runtime/src/in-place/`). Classify every delta into:
   - **Apply** — concrete bugfix, new CLI flag, schema/compaction/encryption guard, model option, or steer/resume protocol improvement.
   - **Watch** — upstream experiment not yet needed in Scout.
   - **Skip** — upstream-specific UI/Effect/Electron plumbing or already handled by Scout.

3. **Surgical Patch & Advance Cursor:**
   Land tested patches onto Scout's existing adapters, then record the synced upstream SHAs:
   ```bash
   bun tools/harness-sync/extract.ts --advance
   ```
