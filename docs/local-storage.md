# Local storage limits

## Local search index

`knowledgeIndexEnabled` in Scout `settings.json` is the single opt-in. Its
UI is **Settings › System › Local search index**. It defaults to false on new
and existing installations. Disabling it stops new collection commits and
future CLI, MCP and web indexing jobs. Search, `scout where` and topic-based
`scout check` return an index-off explanation and activation instructions;
they do not interpret missing coverage as no matches. Live checks without a
topic do not depend on this setting.

Once enabled, explicit CLI warm-ups and the web Search background refresh use
the same bounded store. Turning the setting off does not delete raw harness
transcripts. A web-server startup maintenance child can trim an existing
**derived** index even while indexing is off; it does not discover transcripts.

### Byte budget and retention

The ceiling is **268,435,456 bytes (256 MiB)** combined across:

- `knowledge/knowledge.sqlite`;
- `knowledge/knowledge.sqlite-wal`;
- every file in `knowledge/qmd/`, including unpublished leftovers.

QMD counts because it duplicates extracted content and otherwise allows the
same search feature to exceed its disk budget outside SQLite. SQLite shared
memory and the writer lease are small coordination files, not corpus storage.

Before admitting a write, the store checkpoints the WAL and reserves physical
pages for the transaction, FTS merges and QMD publication. SQLite's page limit
and disabled cache spills enforce that reservation even for poorly compressible
content. The at-rest database is deliberately smaller than the overall cap;
headroom is part of the budget, not additional disk entitlement. A pinned WAL
reader or another writer pauses writes instead of growing storage without limit.

Eviction removes complete collections in `updated_at, id` order, including
chunks, facets, source references, FTS entries and owned QMD files. SQLite
space is reclaimed with incremental vacuum. Legacy databases need a full
`VACUUM` to enable incremental vacuum; it runs only when free disk is at least
**twice the current database file size**, as with control-plane archive
maintenance. An inherited oversized database can therefore remain oversized
until readers release it and sufficient disk is available. Repair can bootstrap
a small foreign-key lookup index before pruning an already-oversized cache;
within-cap schema upgrades use the normal reservation. No new indexing is
admitted in that state. Startup cleanup can resume on the next startup or
explicit indexing attempt. No live service restart is required to change the
setting.

The cross-process writer lease covers QMD publication as well as SQLite writes.
Interrupted building collections are not treated as ready; abandoned temporary
QMD directories are reclaimed. Symlinked database/WAL/QMD storage is rejected
rather than followed or undercounted. Paths outside the configured QMD root are
never deleted. If a writer dies before writing its lease PID, verify no writer
is running before removing the incomplete `<sqlitePath>.writer` directory;
ambiguous ownership fails closed.

Capacity eviction clears complete-window claims and exposes bounded coverage.
Index jobs retain at most 100 records and warm spans at most 200 records.
Session-level facets (including touched paths, tools and record kinds/tags)
are stored once per collection and joined into search results; chunks keep
only document-specific facets. All distinct touched paths remain filterable.
The extractor removes harness plugin lists, local-command caveats and system
reminders from turns and nested tool payloads before titling/chunking. Extractor
and chunk-policy versions invalidate earlier extractions.

## Registry liveness and broker events

Canonical registry rows and durable journal upserts retain the **complete
latest record**, including liveness. The following event kinds are appended
only for a first record or a substantive change:

| Event | Liveness-only fields |
| --- | --- |
| `node.upserted` | `lastSeenAt`, `meshEntrypoints[].lastSeenAt`, plus the shared metadata fields below |
| `actor.registered` | Shared metadata fields below |
| `agent.registered` | Shared metadata fields below |
| `agent.endpoint.upserted` | Shared metadata fields; repeated `metadata.lastFailedAt`; `metadata.startedAt` only when `metadata.source` is `scout-channel` |

Shared metadata fields are `metadata.lastSeenAt` and `metadata.staleAt` when
`staleLocalRegistration` or `staleMeshRegistration` is already true. Stale
flags, replacement agent IDs, peer origin, endpoint state and error text are
substantive. The first `lastFailedAt` remains eventful; later identical failure
observations only refresh the row.

Node discovery renews signed cards on each heartbeat. A forward renewal with
finite increasing `card.issuedAt`/`card.expiresAt`, unchanged positive TTL, and
changed nonce/signature treats those four envelope fields as liveness. Card
appearance/removal, signature-only mutations, TTL changes, keys, fingerprints,
TLS, URLs and capabilities remain substantive. The new signed card is still
persisted and used by mesh verification; event suppression does not weaken
verification.

This is an explicit allowlist, not recursive timestamp removal. Creation,
registration, lifecycle and observed-runtime timestamps remain substantive.
No historical events are deleted by this change; the rolling
retention window still governs retained event history.

### Why consumers do not need per-minute registry events

- `broker-durable-record-store.ts` records canonical `*.upsert` journal entries;
  `sqlite-projection.ts` applies those entries to registry rows independently of
  control events. Restart replay therefore retains current liveness and cards.
- `broker-journal.ts` snapshots/compacts registry upserts by identity. Control
  event suppression does not remove registry replay material.
- Mesh discovery, rendezvous and `mesh-peer-filter.ts` read current node
  records/snapshots, not a history of `node.upserted` notifications.
- Web event policies in `client/lib/broker-event-kinds.ts` invalidate roster and
  fleet data on substantive changes. Roster/fleet polling (60 seconds), home
  polling (30 seconds), and independent `presence.updated` events still refresh
  liveness. Chat does not use endpoint upserts as turn progress.
- The runtime SSE feed still carries substantive registry changes. JetStream's
  message publishing is independent of these four event kinds.

## Disk and memory pressure

- The runtime samples free disk space every 30 seconds. Below the durable-write
  reserve (256 MB, or `OPENSCOUT_STORAGE_MIN_FREE_MB`), it refuses new commands
  with a retryable `broker_busy` error and keeps reads and health serving. When
  space returns, the next sample admits commands again. A retry with the same
  request ID is safe.
- The SQLite projection retries after a failure with a backoff of 1 second,
  doubling to 1 minute. A read or a successful attempt retries at once.
- A runtime that runs from a checkout loads its dependencies through that
  checkout's `node_modules` links. A sibling repository that lists this
  checkout's packages as workspaces rewrites those links into its own install
  store, and deleting that sibling leaves them dangling. Before the first
  import, the launcher points each such link at this checkout's identical store
  entry, or restores this checkout's install with `bun install
  --frozen-lockfile`. While it runs, the runtime repeats the link check every
  minute and raises a `dependencies` health flag for a link it cannot repair.
  Bun keeps a resolved path for the life of a process, so code that already
  went missing needs a restart after the repair.
  `OPENSCOUT_DEPENDENCY_LINK_GUARD=0` turns the check off.

## Agent stdout and stderr

Codex app-server and Claude stream-json transports, plus the tmux pane pipe,
follow the same byte limits. Each stdout/stderr stream keeps an active
file of at most **10 MiB** and one `.1` file of at most **10 MiB**. Oversized
single writes are split; old oversized files are bounded on their next write.
Codex retains its ordered wire-log queue, input backpressure, flush-on-close
and error retention; the queue writes through the bounded sink. Rotation is
synchronous in the owning process so pending appends cannot race a rename.
For tmux, native `scoutd pipe-log --max-bytes <N> <path>` reads pane output
from stdin and rotates the log without keeping a Bun VM per pane (#1003).
Inactive historical logs are not swept retroactively.

## Supervised service log rotation

`rotateLogFileIfNeeded` and `rotateLogsInDirectory`
(`packages/runtime/src/log-rotation.ts`) bound service log files to **20 MiB**
per active file and retain at most **3** gzip-compressed archives (`.1.gz`
through `.3.gz`).

- `BrokerWebControlService` rotates `logs/web/supervised-web.log` with
  `copyTruncate: false` (gzip, then unlink) before spawning a web server
  process.
- `BrokerStorageMaintenance.compact()` rotates live `.log` files in `logs/web`
  and `logs/scoutbot` with `copyTruncate: true`. Copy-and-truncate writes the
  gzipped archive and truncates the active file to 0 bytes in place so a
  running child holding an `O_APPEND` file descriptor continues writing at
  offset 0 without a restart.

## Endpoint prompts and SQLite freelist

- **Endpoint prompt compaction:** `compactEndpointForEvent`
  (`packages/runtime/src/broker.ts`) strips `metadata.systemPrompt` and
  `metadata.roleConfig.systemPrompt` values larger than **512 UTF-8 bytes**
  from emitted `agent.endpoint.upserted` events and replaces each with
  `systemPromptSha256` (16-character SHA-256 hex prefix) and
  `systemPromptBytes`. The live registry and `agent_endpoints` table retain
  the full prompt.
- **Incremental SQLite freelist reclamation:** New control-plane databases
  enable `PRAGMA auto_vacuum = INCREMENTAL` before creating their first table
  (`packages/runtime/src/control-plane-migrations.ts`). During each
  `BrokerStorageMaintenance.compact()` turn, `LazyControlPlaneStore.reclaimFreelistIfOpen({ maxPages: 512 })`
  returns immediately if the store is closed, and otherwise calls
  `SQLiteControlPlaneStore.reclaimFreelist({ maxPages: 512 })` to run
  `PRAGMA incremental_vacuum(512)` and `PRAGMA wal_checkpoint(PASSIVE)` when
  `auto_vacuum` is incremental (`2`) and `freelist_count` is nonzero. Existing
  databases created with `auto_vacuum = 0` remain untouched until an offline
  `VACUUM` enables incremental mode.

## Spine and control-plane rows

Spine (`spine.sqlite`) is the primary store. `control-plane.sqlite` beside it
holds thread events, activity and work items. The runtime trims both in short
steps on its maintenance turns. A step that takes longer than 10 ms halves the
next one, and each target stops after 250 ms of work per turn.

- **Ask receipts:** An accepted ask stores its message once. The invocation
  names it with `{ "$ref": "message", "id": ... }`. A reused message, or one a
  remote authority holds, keeps a full copy on the invocation. Older copies
  become references only when the stored message is the same record.
- **Acceptance envelopes:** `metadata.scoutAcceptance` stays on the Spine
  message. The control-plane copy of that message does not carry it.
- **Control-plane deliveries:** After at least 14 days, a finished delivery
  goes. So does one still `pending`, unless it is leased or its invocation has
  an open flight. Nothing delivers from this table since Spine became primary.
  The message stays.
- **Control-plane sessions and aliases:** A row goes when it expires. A row
  that never got an expiry goes 30 days after it was last seen.
- **Thread events:** Past the retention window (7 days by default), a full
  message or flight payload becomes a reference to the stored record. Readers
  get the same event.

`scout storage tables` reports each store read-only: its size against a
200 MiB target, WAL size, free pages, `auto_vacuum` mode and largest tables.
When there are no free pages, the size is live rows and a `VACUUM` will not
shrink the file much.

## macOS Spotlight and Time Machine hygiene

On macOS, `applyScoutStorageHygiene` (`packages/runtime/src/macos-storage-hygiene.ts`)
runs asynchronously after broker startup and protects existing Scout churn
directories without requiring `sudo`:

- `runtime`
- `runtime/codex-background-home` and `runtime/codex-background-home.noindex`
- `logs`
- `control-plane/history`
- `trace-archives.noindex`

Missing directories are skipped until they exist and hygiene runs again. For
each existing directory, Scout runs `tmutil addexclusion` to keep future Time
Machine backups and local snapshots from including that path (blocks already
pinned in existing local snapshots are not dropped retroactively), and writes
a `.metadata_never_index` marker. Because modern macOS Spotlight (`mds_stores`)
does not reliably honor `.metadata_never_index` inside non-root subdirectories,
Scout stores new cold trace archives under `trace-archives.noindex` and
recognizes `codex-background-home.noindex` alongside `codex-background-home`
in `local-agents.ts` and `tail/codex-source.ts`. Run `scout traces protect` to
apply exclusions immediately and inspect Spotlight and Time Machine status.

## Harness trace rotation and cold backends

Scout spawns background Codex flights (`placement: "background"`) with
`CODEX_HOME` set to `~/.openscout/state/runtime/codex-background-home` by
default. The old macOS path
`~/Library/Application Support/OpenScout/runtime/codex-background-home`
is a legacy fallback only.
Foreground and pre-existing user threads continue to use `~/.codex`.

`scout traces` (`packages/cli/src/cli/commands/traces.ts` and
`packages/runtime/src/trace-rotation/`) rotates idle `.jsonl` transcripts for
`codex-background` by default, and for user `~/.codex` and `~/.claude` stores
only when opted in (`--include-user-harnesses` or `--harness`).

Each rotation run follows five steps:

1. Discover `.jsonl` files and skip any file held open by a process (`lsof`)
   or modified more recently than `--older-than` (default `14d`).
2. Build a deterministic, model-free Markdown digest (`digest.ts`) containing
   conversation turns, working directory, GitHub PR links, and git commit
   lines.
3. Redact common secrets (`redact.ts`: GitHub tokens, OpenAI, Anthropic, AWS,
   Google, and Slack keys, Bearer authorization headers, and PEM private keys)
   from both the digest and the raw JSONL before writing or uploading.
4. Gzip the redacted JSONL, compute its SHA-256 digest, write the digest and
   compressed blob through the selected `TraceArchiveBackend`, and store a
   local receipt in `<archiveRoot>/receipts/<id>.json`.
5. Remove each local raw `.jsonl` file only when `--evict` is set, `--dry-run`
   is false, and both `putBlob` and the local receipt write succeed. For the
   `github` backend, `finalize()` commits and pushes staged digests after the
   batch finishes.

Three backends implement `TraceArchiveBackend`
(`packages/runtime/src/trace-rotation/backends.ts`); the CLI `--backend` flag
accepts `local` and `github`:

| Backend | Digests | Cold `.jsonl.gz` blobs |
| --- | --- | --- |
| `local` | `<archiveRoot>/digests/<host>/<harness>/<YYYY-MM>/<date>-<id>.md` + `<archiveRoot>/digests/index.jsonl` | `<archiveRoot>/blobs/<host>/<harness>/<YYYY-MM>/<id>.jsonl.gz` with SHA-256 readback verification and optional byte cap |
| `github` | Committed and pushed to a private GitHub repo (`--repo <owner/repo>`) | One GitHub Release asset per trace (`<harness>-<id>.jsonl.gz`) on monthly per-host tag `traces-<host>-<YYYY-MM>`, keeping raw traces out of Git history and GitHub's 100 MB file limit |
| `object-http` | Programmatic blob-only backend (no `putDigest`) | Presigned HTTP `PUT`/`GET` for S3, R2, or GCS object storage |

Common commands:

```sh
scout traces status
scout traces rotate --dry-run --older-than 14d
scout traces rotate --backend github --repo <owner/repo> --older-than 14d --evict
scout traces protect
scout traces fetch <trace-id> --out restored.jsonl
```

## Control events reference their record

Most control events announce the record their command just journaled:
`flight.updated` carries the flight, `message.posted` the message,
`invocation.requested` the invocation. When an event's record equals the record
line the journal wrote last for that id, the event line stores its envelope and
`payloadRecord: { field, id, sha256 }` instead of a second copy
(`broker-journal-event-refs.ts`).

- Every journal reader restores the copy before a visitor sees the entry, so
  the SQLite projection, compaction, history rotation and diagnostics receive
  complete events. The digest proves the restored record is the one the event
  carried.
- A tail replay continues from the records its previous pass held, so a record
  written just before the replay cursor still resolves.
- Compaction re-thins against the records its output retains. An event whose
  record line is dropped is written complete.
- An event whose record line is gone is read as `{ id }` with
  `recordUnavailable: true`, never as a different version.
  `unresolvedEventRecordCount()` reports how often this happened; it is 0 in a
  healthy journal.
- Registry events (`node.upserted` and similar) keep their copies: compaction
  keeps only the latest registry upsert, so an older version is not there to
  reference.


## Review quarantined projection records

`scout quarantine list` lists unresolved preserved records. `show <id>` displays
the failure, original data, and recent review decisions; `--json` retains the
exact base64 evidence and digest for tooling.

- `scout quarantine defer <id>` leaves the record unresolved for later. Use
  `list --status deferred` to return to it. Its read fence remains in place.
- `scout quarantine acknowledge <id>` records review without retrying or
  claiming the underlying record was repaired.
- `scout quarantine retry <id>` explicitly attempts derived-projection repair.
  The first supported kinds are messages and conversation read cursors. Retry
  verifies the preserved bytes, locates the record in the retained canonical
  journal, and applies its latest value at a fixed boundary. It never starts
  an agent, resends a message, or injects preserved bytes as a new command.

Unsupported kinds, malformed evidence, missing parents, and records requiring
archive reconciliation remain quarantined with a recorded failure. A successful
retry marks the record resolved and removes only its own read fence. Original
evidence and decisions remain stored. A subsequent projection failure reopens
the record. Existing quarantined records are never retried automatically.
