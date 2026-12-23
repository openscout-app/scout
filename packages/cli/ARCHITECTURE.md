# `@openscout/scout` (`packages/cli`) Architecture

`packages/cli` ships the `scout` CLI, the local MCP server (stdio and shared HTTP), the standalone `scout chat` client, and the Claude Code statusline helper. Every surface is a thin client over the local Scout runtime (`@openscout/runtime`) and wire contracts (`@openscout/protocol`).

## Entrypoints and Bundle Budgets

`packages/cli/bin/scout` (and `bin/scout.mjs`) selects Bun or falls back to the Node bundle for bootstrap/version/help/statusline/chat. `packages/cli/scripts/build.mjs` compiles four entrypoints and verifies 8 static closure budgets in `scripts/check-bundle-closures.mjs`:

| Source entry | Dist bundle | Purpose | Cold-start budget |
| --- | --- | --- | --- |
| `src/main.ts` | `dist/main.mjs` | Primary Bun CLI (`--version` fast path before `src/cli/main.ts` and dynamic command dispatch) | Entry `<= 32 KiB`, `cli-main <= 450 KiB`, `cli-main-dispatch <= 480 KiB` |
| `src/node-main.ts` | `dist/node/main.mjs` | Node fallback for `--version`, `--help`, headless `setup`/`doctor`/`config`, and `hook ingest` | Entry `<= 60 KiB`, `node-onboarding <= 420 KiB` |
| `src/chat-main.ts` | `dist/chat.mjs` | Standalone `scout chat` / `scout-chat` client (needs no local runtime) | Entry `<= 60 KiB` |
| `src/statusline.ts` | `dist/statusline.mjs` | Claude Code statusline helper (selects instance before importing `cli/commands/statusline.ts`) | Entry `<= 45 KiB`, total `<= 95 KiB` |

## Three-Layer Dependency Contract

Dependencies flow strictly downward. No lower layer imports a higher layer, and peer surfaces do not reach across into each other:

```text
  src/cli/    (CLI dispatch, commands, extensions, guide)
  src/mcp/    (MCP server, tool registrars, transports, MCP apps)
       │
       ▼
  src/lib/    (shared client logic: core/broker, core/mesh, core/setup, host, ui, shared)
       │
       ▼
  @openscout/runtime (curated facades + approved lightweight leaves)
  @openscout/protocol + @openscout/client
```

`scripts/check-cli-boundaries.ts` enforces this contract on every `bun run check` using a shrink-only baseline (`scripts/cli-boundaries-baseline.json`):

- **Layer rules:** `lib/` never imports `cli/` or `mcp/`; `mcp/` never imports `cli/` (`0` violations); `cli/` never imports `mcp/` (`0` violations, with MCP/channel/mesh-bridge launchers explicitly allowlisted in `cli/commands/{mcp,mcp-install,mcp-install-wiring,channel,mesh-bridge}.ts`).
- **Workspace isolation:** relative imports never escape `packages/cli/`.
- **Command discipline:** commands avoid sibling command imports and avoid `process.exit()` (prefer `ScoutCliError` / `process.exitCode` so piped stdout drains cleanly).
- **Cold-start and hot-path fences:** `COLD_START_FILES` (`statusline.ts`, `cli/main.ts`, `cli/main-dispatch.ts`, `cli/discovery-env.ts`, `cli/extensions/extension-context.ts`) cannot statically import broad runtime barrels (`@openscout/runtime`, `@openscout/runtime/config`); hot paths (`ask`, `wait`, `statusline`, `main-dispatch`) cannot pull full registry snapshots (`loadSpineScopedContext` / `loadSpineLiveSessionContext`).
- **Runtime import policy:** prefer curated `@openscout/runtime/<facade>` subpaths (`client`, `daemon`, `config`, `setup`, `harnesses`, `mesh`, `pairing-security`, `routing`, `storage`, `extensions`) or the explicitly approved lightweight leaves (`instance`, `local-config`, `support-paths`, `claude-statusline`, `mesh-peer-client`, `mesh/pinned-https-client`, `mesh/local-auth`) that keep cold-start closures small and isolate X.509 decorator globals from `@openscout/runtime/mesh`.

## Directory Map

```text
packages/cli/src/
  main.ts | node-main.ts | chat-main.ts | statusline.ts
  cli/
    main.ts, main-dispatch.ts, registry.ts, argv.ts, context.ts, output.ts, errors.ts, help.ts
    commands/        One module per CLI subcommand
    extensions/      Extension install, archive, digest, permissions, and context execution
    guide/           Interactive CLI guide flow and history
  mcp/
    scout-mcp.ts     Server assembly and tool-profile wiring
    context.ts       Per-call session scope (env, cwd, sender, notifications)
    schemas.ts, helpers.ts, default-dependencies.ts, local-tool-profile.ts, agent-directory.ts
    tools/           All MCP tool registrars (strictly zero direct process.env / process.cwd reads)
    transport/       Shared HTTP daemon, stdio lifecycle, peer-process identity, Codex threads,
                     Scout channel, mailbox notifications, mesh bridge runtime, and MCP events
    apps/            HTML MCP App bundles and registration
  lib/
    core/
      broker/
        request.ts   Unified runtime JSON client (UDS-first, socket-only fence, error formatting)
        transport.ts Health, node/context/snapshot/capability/catalog/invocation/rendezvous reads
        url.ts       Runtime URL resolution
        sender.ts    Sender & session identity resolution
        harnesses.ts Supported Scout/local harness parsing
        flights.ts   Flight & invocation lookup, wait resolution/streaming, cancel, steer, interrupt
        directory.ts Agent roster tags, directory reads, and `who` listing
        board.ts     Boards, work items, claims, checkpoints, moves, lifecycles, derived records
        labels.ts    Label briefs, feeds, and cancel targets
        messages.ts  Channel ids/names, message/feed/activity reads, read cursors, task replies, watch
        voice.ts     Relay voice config, on-air lock, and optional ffplay speech output
        ask*.ts      Ask command dispatch, inline waits, runtime retries, and direct fallback
        service.ts   Remaining ask/delivery/agent-registration orchestration
      agents.ts, crew.ts, machines.ts, tail.ts
      mesh/          Mesh discovery, trust, peer fetches, and remote read helpers
      setup/         Headless onboarding, readiness, runtime probes, and command locks
      providers/     Provider listing and usage reports
      a2a/           Outbound A2A client and receipt helpers
      decisions.ts, decision-file.ts, input-file.ts, task-image.ts, radar-filters.ts,
      runtime-read.ts, chat-listening.ts
    host/            Host inventory, app lifecycle, manifest, reconcile, and repair
    ui/terminal/     Plain and TTY formatters
    shared/          Errors, product metadata, paths, and version helpers
```

## Runtime Transport and Shared-HTTP Session Isolation

- **One broker JSON client:** CLI commands, MCP tools, and channel delivery talk to the local runtime through `lib/core/broker/request.ts` (`requestBrokerJson` / `createBrokerJsonRequest`) or `lib/core/broker/transport.ts` (`brokerReadJson` / `brokerPostJson`). Both resolve the local control Unix socket (`resolveBrokerSocketPathForBaseUrl`) and enforce `OPENSCOUT_BROKER_SOCKET_ONLY` and loopback-only transport rules. Offline fallbacks (such as `cli/commands/session.ts` and `cli/commands/scope.ts`) gate strictly on `isConfirmedBrokerAbsentError` (`ENOENT` / `ECONNREFUSED`).
- **Shared-HTTP isolation:** One shared local MCP HTTP server (`mcp/transport/shared-http.ts` + `mcp/transport/shared-tools.ts`) serves multiple concurrent harness sessions without leaking environment variables or attribution keys across callers:
  - Launcher session keys (`SESSION_KEYS`, including `CODEX_THREAD_ID`, `OPENSCOUT_CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`, `OPENSCOUT_SESSION_ID`, `OPENSCOUT_CREW_ROLE`, `OPENSCOUT_ATTRIBUTION_KEY_FILE`, `TRACEPARENT`, `TRACESTATE`) are stripped from the shared process environment.
  - Each tool call runs inside an `AsyncLocalStorage` session context (`ctx.call()`), and `setBrokerRequestEnvResolver` in `@openscout/runtime/client` binds broker request attribution and socket resolution to the active call's env.
  - `mcp/context.test.ts` statically enforces that no file under `mcp/tools/` references `process.env` or `process.cwd(`.

## Where New Code Goes

- **New CLI command:** add `src/cli/commands/<name>.ts`, register it in `src/cli/registry.ts` and `src/cli/main-dispatch.ts`, and put reusable runtime/broker logic in `src/lib/core/` so MCP tools can share it without importing `src/cli/`.
- **New MCP tool:** add a registrar under `src/mcp/tools/` wired from `src/mcp/scout-mcp.ts`. Read env, cwd, and sender exclusively from the per-call `McpServerContext` (`ctx.call()`), never `process.env` or `process.cwd()`.
- **New runtime HTTP endpoint:** add the path helper in `src/lib/core/broker/paths.ts` and the typed wrapper in the owning domain module (`transport.ts`, `board.ts`, `labels.ts`, `messages.ts`, or `request.ts`), not `broker/service.ts`.

## Verification Commands

```bash
bun run check                                         # sync-exec fence, core/CLI boundaries, all package types
bun run --cwd packages/cli build                      # builds dist bundles and checks all 8 closure budgets
bun run --cwd packages/cli test:happy                 # packaged CLI smoke and pipe-drain tests
bun test packages/cli/src/mcp/transport/shared-http.test.ts
bun test packages/cli/src/mcp/context.test.ts
bun test scripts/check-cli-boundaries.test.ts
```
