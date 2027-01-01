# Scout core

This repository is the Scout core. It holds the runtime, the protocol, the
harness adapters, the `scout` CLI and MCP server, the TUI, `scoutd`, and the
host side of phone pairing. The Mac, iOS, Android, and web apps and the hosted
services live in a separate repository. Do not add app or UI source here.
[docs/public-source-boundary.md](docs/public-source-boundary.md) draws the
boundary.

## Layout

| Path | Holds |
| --- | --- |
| `packages/protocol` | `@openscout/protocol`: contracts, identities, routing metadata, record types |
| `packages/runtime` | `@openscout/runtime`: the runtime, persistence, service custody, mesh, delivery |
| `packages/core` | V2 invocation pipeline, registry, guards and event store |
| `packages/mesh` | V2 peer resolution, signing and forwarding, not the MCP extension |
| `packages/adapters` | V2 harness invocation and runtime bridge, not transcript extraction. Local structured invocation requires `OPENSCOUT_V2_LOCAL_INVOCATION=1`. |
| `packages/client` | HTTP, Unix socket and cursor-stream client for Spine |
| `packages/board-app` | Host-served Vercel Board MCP App |
| `packages/vercel-board-worker` | Supervised Node worker for Board operations |
| `packages/scoutd-darwin-arm64` | Prebuilt Apple silicon supervisor |
| `packages/cli` | `@openscout/scout`: the CLI and MCP server, with the runtime and pairing bundled into its install |
| `packages/pairing` | `@openscout/pairing`: host side of phone pairing: encrypted bridge, controller, phone RPC |
| `packages/agent-sessions` | `@openscout/agent-sessions`: harness adapters and session extraction |
| `packages/session-trace` | Headless live-session trace model |
| `packages/mesh-extension` | HTTP adapter for the default MCP core tools |
| `packages/scout-tailscale` | Python client for owner-approved guest access over Tailscale |
| `crates/scoutd` | Native daemon for the base service: supervisor, probes, repo scan and diff |
| `crates/scout-tui` | Terminal UI |
| `crates/openscout-repo-service` | Compatibility wrapper over the `scoutd` repo service |
| `docs/agent/` | Dense specs for agents. Start at `docs/agent/README.agent.md` |

Core code must not import app source. Behavior that a client needs moves down
into a package here first.

## Rules

- Prose and UI say `runtime`; code, script, and spec filename identifiers remain stable.
  Keep `runtime:broker`, `broker-daemon.ts` and `broker.agent.md` literal.
- The runtime is the only writer of Scout records. Clients and adapters send
  commands through its API.
- Harness transcripts are observed source material. Do not import them as
  Scout messages.
- One target is a DM. A group needs an explicit channel. Broadcast is opt-in.
- Route from target metadata. A message body is payload, not routing.
- Mesh means reachability and coordination. It does not mean exactly-once
  delivery, consensus, or transcript replication.
- A harness or session mismatch must fail with an actionable diagnostic. It
  must not hang.
- Scout assumes trusted local users and agents. Do not claim enterprise,
  compliance, or multi-tenant readiness.
- Use Bun 1.5.0 or newer.

## Test against your own instance

A checkout runs as its own Scout instance, with its own state, ports, and
service label. Test there. The installed runtime on port 43110 belongs to the
person whose machine it is.

- `bun run runtime:broker` starts the `dev` instance: runtime 24400, web 24410,
  pairing 24420–24422. A linked worktree gets `dev-<folder>` and its own ports.
- `scout --instance dev <command>` talks to that instance. Plain `scout` talks
  to the installed runtime.
- `scout instance list` shows the claimed instances and their ports.
- You must not stop, restart, or repoint the installed runtime
  (`app.openscout`) unless you are asked to.

[docs/dev-instances.md](docs/dev-instances.md) has the details.

## Checks

- For core, mesh or adapters, run `bun run check:v2` separately. It checks
  the v2 boundaries and all three packages.

- Run the check for each package you change:
  `bun run --cwd packages/<name> check`. Protocol, runtime, pairing, cli, client,
  agent-sessions, session-trace, and mesh-extension have one.
- Pairing tests need `--isolate`. Use `bun run --cwd packages/pairing test`.
- `bun run build:aot` builds experimental shared-runtime programs. Launch
  remains opt-in with `OPENSCOUT_USE_AOT=1`.
- Run the narrowest affected tests while you work.
- When changing tests or removing behavior, use [test hygiene](.agents/skills/test-hygiene/SKILL.md) to tidy the suite through judgment.
- New or changed process spawning or shell execution: `bun run sync-exec:fence`.
- Before you hand off a change: `bun run check` and `bun run test:changed`.
- Before merge: run `bun run test:unit` once per pull request on the exact head.
  The change-based handoff gate does not replace this full-suite merge gate.
- Changes touching guest access, direct Tailscale transport, or `packages/scout-tailscale`:
  also run `bun run test:connections-gate` on the exact head (runs both runtime and Python connector journeys).
- CI also runs `bun run check:core` (no app imports) and
  `bun run check:presentation` (public repository presentation).
- Rust: `bun run scoutd:check`, `bun run scoutd:test`,
  `bun run scout:tui:check`, `bun run repo-service:check`.
- `bun run docs:generate` regenerates `llms.txt` and `docs.json` from `docs/`.
  This file is written by hand. Dewey does not generate it.

## SQL reads

Write raw SQL. Do not add an ORM, a query builder, or generated queries.

1. Every read is bounded: a `LIMIT`, or equality on a unique key. Page by keyset,
   `(created_at, id) < (?, ?)`. Do not use `OFFSET`.
2. Every table in the plan is a `SEARCH`. Check before you commit:
   `bun run sql:explain "<sql>"` prints the plan and its verdicts against the
   migrated core schema. Add `--db <path>` to plan with another database's
   schema and statistics.
3. Filter, join and sort on raw columns. No function, `CASE`, `CAST` or
   `json_extract` around a column in `WHERE`, `ON` or `ORDER BY`. Timestamps are
   integer milliseconds; compare them directly.
4. One action runs a fixed number of statements. Pass a list of ids as
   `json_each(?)`. Do not run a statement inside a loop over rows.
5. Pick the page first, then hydrate it: select the ids with a `LIMIT`, then join
   the rest to those ids. No window function or `GROUP BY` over a whole table.
6. Name the columns. No `SELECT *`. Select a `*_json` column only when the caller
   reads it; for one field, use `json_extract(col, '$.field') AS field`.
7. An index is a core change. Add it to the core schema, then run
   `bun run --cwd packages/runtime db:index-ddl`; mirrors take their indexes
   from `CONTROL_PLANE_INDEX_DDL`. Land it before the query that needs it.
8. A new exported read gets a counted test with `@openscout/runtime/sql-gate`:
   `assertAction(db, () => read(...), { statements, rows, bytes })`.
9. Before you add a mirror read, check `/v1/coordination/*`. Most lists are
   already served there.
10. A hot read is `O(limit)`: ten times the rows must not cost more statements,
    rows or SQLite steps for the same page. A clean plan does not prove it. Add
    the read to `packages/runtime/src/coordination/counted-work.test.ts`, which
    runs it at 40 and at 400.
11. Do not count or load an active set on each read. Keep it with a trigger or
    from the change log, as `peer_mirror_work_count` and `live-set.ts` do. In
    the runtime, read `runtime.peek()`; `snapshot()` copies every collection.

## Commits and pull requests

- Do not create or comment on GitHub issues unless the operator explicitly
  asks. Report internal failures in the handoff or through private Scout
  feedback when authorized. Public issues are not an agent work queue.
- Follow [branches](CONTRIBUTING.md#branches). Maintainer work happens
  directly on `openscout-app/scout`: start each topic worktree from its
  `main`, push the topic branch there, and open the pull request with
  `gh pr create --repo openscout-app/scout --base main`. There is no
  maintainer fork and no promotion step. Historical integration branches are
  not PR or release bases.
- Commit subjects are plain sentences: `Fix session route resolution`,
  `Clarify runtime ownership`.
- Do not add AI co-author trailers or "Generated with" lines.
- [CONTRIBUTING.md](CONTRIBUTING.md) lists what a pull request description
  must contain.
- This repository is public. Do not commit local paths, host names,
  credentials, or private source.
- Do not run the `release`, `ship`, `publish`, or `bump` scripts unless a
  maintainer asks you to.

## Read next

- [docs/agent/README.agent.md](docs/agent/README.agent.md): records, the
  first-run ladder, and the rules for routing and runtimes.
- [docs/architecture.md](docs/architecture.md): the data model and identity.
- [CONTRIBUTING.md](CONTRIBUTING.md): setup and pull requests.

<!-- scout:begin -->
## Scout

- Work for another agent, or on another machine, goes through Scout: `scout ask` (MCP `ask`).
- Another machine: `scout ask --on <host> --project <path on that host> --harness <claude|codex>`; `scout hosts` lists machines and their projects. Don't ssh in to launch agents.
- If the operator permits feedback, automatically report a verified Scout issue once with `scout feedback --note-only "<sanitized summary>"` if supported. Include the step and expected vs observed behavior. Omit credentials, identifiers, paths, private content, logs and attachments. Skip task failures, permission gates, pending waits and reporting failures.
- Syntax: `scout ask --help`, `scout help --detail`. Added by `scout setup agents-md`; `scout setup agents-md --remove` takes it out.
<!-- scout:end -->
