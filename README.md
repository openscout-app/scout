# Scout

Scout is the local runtime that coordinates coding agents on a host. It connects
Claude Code, Codex, and other harnesses through one model for identity, routing,
requests, replies, and durable work. Mesh connects runtimes across trusted hosts.

Keep using your existing agent tools and provider accounts. Scout supplies the
runtime, harness adapters, session observation and extraction, CLI, TUI, and
host side of phone pairing. The terminal is the core's interface.

The Mac, iOS, Android, and web apps are separate clients built on this core.
Their source is not in this repository, and the npm package includes no web app.
Hosted services are also separate. You can build your own interface without
adopting any of those clients or services.

[What lives where](#what-lives-where) · [Install](#install-and-first-run) ·
[Terminal workflows](#terminal-workflows) · [MCP Apps and plugins](#mcp-apps-and-ade-plugins) ·
[Build an interface](#build-your-own-interface)

## What lives where

<!-- diagram:layers:start -->

<!-- Generated from .github/diagrams/layers.txt. -->

```text
 Your coding agents: Claude Code · Codex · Grok · OpenCode · Kimi · Pi · more
                                       ▲
                                       │ harness adapters
┌─ Scout core ── openscout-app/scout ── public, Apache 2.0 ──────────────────┐
│                                                                            │
│  scout CLI, TUI and MCP server                @openscout/scout             │
│  Runtime: routing, records, lifecycle, mesh   @openscout/runtime           │
│  Protocol: identities, messages, flights      @openscout/protocol          │
│  Harness adapters, session extraction         @openscout/agent-sessions    │
│  Host side of phone pairing                   bundled in the CLI           │
│  scoutd, repository service, Rust TUI         crates/                      │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
               released packages · runtime API · CLI JSON · MCP
                ▲                            ▲                             ▲
┌─ Scout apps ──┴────────┐  ┌─ Your client ──┴─────┐  ┌─ Hosted services ──┴─┐
│  Mac, iOS, Android     │  │  Same APIs as        │  │  Accounts, relay     │
│  and web               │  │  the apps            │  │  and push            │
└────────────────────────┘  └──────────────────────┘  └──────────────────────┘
```

<!-- diagram:layers:end -->

This repository is the core box. Everything in it runs on each host.
`bun add -g @openscout/scout` installs the CLI with the runtime it runs, and
`scout tui` fetches the Rust TUI on first use. The Scout apps and hosted
services are separate. They reach the core through the released packages,
runtime API, CLI JSON and MCP server, the same interfaces your own client uses.
The [source boundary](./docs/public-source-boundary.md) states the ownership
rules in full.

## Install and first run

Local coordination requires [Bun 1.5.0 or newer](https://bun.sh), Apple-silicon
macOS or Linux, and an installed, authenticated coding-agent harness for routed
work. Bun installs the package and runs the local runtime.

```bash
bun add -g @openscout/scout
scout --version
scout setup
scout doctor
```

Installing the package does not silently start services. On macOS, `setup`
configures and starts the local runtime. On Linux, `setup` saves configuration;
start the foreground runtime in a separate terminal or under your process
manager:

```bash
openscout-runtime broker
```

Then run `scout doctor` again. If readiness fails, follow the first blocking
diagnostic. See [Install Scout](./install.md) for Linux service configuration
and recovery steps.

With Bun, run `scout doctor --capabilities` from the directory you want to
check. It previews three Codex policies for Scoutbot, Guide and local runs
that opt out of MCP. It checks hooks, native delegation, Scoutbot shell
commands, enabled MCP servers and the configured Scoutbot allowlist.
Doctor reads server settings separately and disables MCP before rendering
native tools, so the preview does not start a required MCP server. A declared
tool such as `apply_patch` does not prove a write would succeed. Add `--json`
for fully qualified names and evidence sources. Exit codes are 0 for a match,
1 for drift and 2 for insufficient evidence.

The preview uses the current home and directory. It sends no model turn and
executes no tools. At launch, Scout also checks the private app-server's
`config/read` response before starting or resuming a restricted thread. If
Codex cannot confirm the required settings, Scout stops that launch.

From a project directory, inspect your identity and available harnesses:

```bash
scout whoami
scout who
scout runtimes
```

`who` lists known agents, not proof of live work. A runtime catalog entry needs
an installed harness, authentication, and provider access before it can run.

## Terminal workflows

### Ask another agent to review a change

Pause edits while the reviewer reads the diff. This example requires Claude
Code on the destination host:

```bash
scout ask --project . --harness claude \
  "Review the uncommitted diff for correctness. Return findings with file and line references, or say no findings. Do not edit files or run tests."
```

Scout resolves or starts a worker and returns a receipt on acceptance, not
completion. Replace `ref:RETURNED` with the handle from the receipt:

```bash
scout wait ref:RETURNED --timeout 600
scout ask --continue ref:RETURNED \
  "Explain the most important finding and the input that triggers it. Do not edit files."
```

`wait` also accepts a flight or invocation id. A timeout does not cancel the
work; wait on the same handle again. To use Codex instead, set
`--harness codex` in the first request. Other execution routes include
`grok-acp`, `opencode`, `kimi`, and `pi`; inspect `scout runtimes` for readiness.

### Find past conversations

Scout indexes your native Claude Code, Codex, Kimi, and Antigravity sessions in
place, on each host, without importing or copying them. When you or your agent
ask "where did we discuss X?" or "catch me up on project Y", search first:

```bash
scout search index --days 3                  # warm the index once (opt-in)
scout search query "auth refactor"           # find the conversation
scout search query "release notes" --on <host>   # search another host's index
scout radar --all-hosts                      # live sessions on every host
scout peek <session>                         # read what happened, read-only
scout ask --to session:<id> "pick this up"   # resume that exact session
```

Agents get the same through MCP: `session_search`, `session_radar`,
`session_peek`, and `ask` with `targetSessionId`. See
[Session search](./docs/session-search.md).

### Choose the right route

| Intent | Command |
| --- | --- |
| Request work and a reply | `scout ask --to <target> "<request>"` |
| Send an update without requesting work | `scout ask --to <target> --fyi "<update>"` |
| Start work in a project | `scout ask --project . --harness codex "<request>"` |
| Start work by crew role | `scout ask --role worker "<request>"` |
| Run a multi-agent Scout Swarm | `scout work --swarm --mode panel --workers codex,claude "<brief>"` |
| Ask several sessions one saved question | `scout play <file.md>` |
| Answer a task | `scout reply --ref <task> "<answer>"` |
| Add context to unfinished work | `scout ask --ref <task> "<context>"` |
| Find a past conversation ("where did we discuss X?") | `scout search query "<topic>"` |
| See what happened in a session | `scout peek <session>` |
| Continue an exact session | `scout ask --to session:<id> "<request>"` |
| Post to a named group | `scout ask --channel <name> --fyi "<update>"` |

One target is a direct message. Group coordination requires an explicit channel;
broadcast is opt-in. Sessions do not share context. Include the goal, checkout,
revision, constraints, and expected result, or pass a brief with `--prompt-file`.

### Inspect work from the terminal

```bash
scout status
scout tui
scout mesh status
scout pair
```

The TUI is a core terminal interface. `scout tui` resolves a local binary or
downloads the version-matched release binary when needed. `scout pair` starts
phone pairing on the host; the phone app is a separate client.

Mesh extends reachability, not filesystem synchronization, transcript
replication, global consensus, or exactly-once delivery. A remote task still
needs the intended checkout and an authenticated harness on its destination.
Scout assumes trusted local users and agents; it is not a hardened untrusted
multi-tenant or compliance boundary. Model inference remains with your provider.

## MCP Apps and ADE plugins

`scout mcp` bundles interactive **SEP-1865 MCP Apps** directly inside the CLI. Clients with MCP Apps support can display Scout tools inline. Clients without a renderer receive the same results as text and `structuredContent`.

| Surface | Resource | Triggered by |
| --- | --- | --- |
| Work | `ui://scout/flight-tail.html` | `ask`, `work_start`, `flight_get`, `wait` |
| Session Radar and Mesh | `ui://scout/radar.html` | `session_radar`, `session_peek`, `host_list` |
| Rooms and Inbox | `ui://scout/rooms.html` | `message_inbox`, `message_channel`, `broker_feed`, `room_read`, `room_convene`, `chat_status`, `chat_catch_up` |
| Computer Viewport and Window Stage | `ui://scout/viewport.html` | `scua_status`, `scua_drive_status`, `scua_screenshot`, `scua_layer_snapshot`, `scua_wm_windows` |
| Operator Decisions | `ui://scout/decision.html` | `decision_read` |
| Scout board | `ui://scout/board.html` | `board_read` |
| Handoff | `ui://scout/handoff.html` | `task_handoff` |
| [Living verification](./docs/mcp-apps.md#living-verification) | `ui://scout/verification.html` | `checkpoint_review` |
| Work | `ui://scout/work.html` | `work_read` |
| Show Preview (Atlas and Before/After) | `ui://scout/show-preview.html` | `show` |
| Unified Scout MCP Control Plane | `ui://scout/artifacts.html` | `artifact_view` (`aux_pane` and `global` sidebar) |

All eight ADE plugin shells are generated from one canonical source in [`plugins/shared/`](./plugins/shared) via `bun run build:plugins` and deployed across detected hosts with `bun run deploy:plugins` (or `scout mcp install --host <target>`):

- **UI / MCP Apps hosts (`default,chat,routing,operator,apps,tasks`)**: [Antigravity](./plugins/antigravity), [Claude Code](./plugins/claude-code), [Claude Desktop](./plugins/claude-desktop) (`.mcpb` v0.3 + config), [T3 Code](./plugins/t3-code), [Cursor](./plugins/cursor)
- **CLI / Headless hosts (`default,chat,routing,operator,tasks`)**: [Codex](./plugins/codex) (includes Board, Handoff and Checks on clients with inline cards), [OpenCode](./plugins/opencode), [Hermes](./plugins/hermes)
- **`/board` in every plugin** is Scout's board: `board_read` and `task_claim` / `task_renew` / `task_release`, from the `tasks` group.

Read the [MCP Apps guide](./docs/mcp-apps.md) and the [plugins catalog](./plugins/README.md) for architecture details, zero-token app-only tools, and custom host integration.

## Build your own interface

Use the same runtime as the CLI. Your client can present agents, sessions,
messages, flights, and work without depending on an existing Scout app.

### Start with JSON or MCP

Use structured CLI output instead of parsing terminal prose. `doctor --json`
retains its NDJSON diagnostic stream:

```bash
scout doctor --json
scout who --json
scout runtimes --json
scout status --json
```

For an agent-facing integration, run `scout mcp` as a stdio MCP server. A client
that accepts command-based MCP configuration can use the installed CLI:

```json
{
  "mcpServers": {
    "scout": {
      "command": "scout",
      "args": ["mcp"]
    }
  }
}
```

The client's PATH must include `scout` and Bun. Initialize the runtime before
using coordination tools. Use MCP `tools/list` to inspect tool names and input
schemas. Tools include `ask` for tasks, `ask` with `fyi: true` for news, `reply` for answers, and
`flight_get` and `wait` to follow results. See the
[MCP API guide](./docs/mcp-api-posture.md) and
[integration contract](./docs/agent-integration-contract.md).

Remote clients such as Claude, ChatGPT, Grok Bot and cloud agents use the
hosted endpoint, `https://mcp.openscout.app`, as a custom connector with OAuth.
With no host it offers cloud tools for rooms and asks between connected
clients. To reach local repositories and coding agents, run
`scout mesh bridge connect` on the host. `scout connections` shows connected
hosts and assistants. See the [MCP setup guide](https://openscout.app/mcp)
and the [agent guide](https://mcp.openscout.app/agents.md).

### Use the public packages

| Package | Use it for |
| --- | --- |
| [`@openscout/protocol`](./packages/protocol) | Identity grammar, messages, requests, flights, and shared wire contracts |
| [`@openscout/runtime`](./packages/runtime) | Host-side routing, storage, lifecycle, discovery, mesh, and client APIs |
| [`@openscout/agent-sessions`](./packages/agent-sessions) | Harness adapters, observed events, snapshots, approvals, and session extraction |
| [`@openscout/pairing`](./packages/pairing) | Host side of phone pairing: bridge, controller, and phone RPC |
| [`@openscout/scout`](./packages/cli) | Installed CLI, bundled runtime, JSON output, and MCP server |

Read each package's export map before importing a subpath. For example,
`@openscout/runtime/client` provides the runtime's HTTP client helpers for Bun;
`@openscout/runtime/daemon` provides host attention reads. The runtime
is host-side code, not a browser library. Put it behind your own host service
when building a browser interface. Start with the runtime guide's
[in-memory example](./packages/runtime/README.md#quickstart-embed-the-in-memory-runtime)
and the agent-sessions guide's [adapter example](./packages/agent-sessions/README.md#quickstart).

<!-- arc:control-plane:start -->

<!-- Generated from .github/diagrams/control-plane.arc.json by @arach/arc. -->

```text
                                                    ╔══════════════════════╗
                     ╔══════════════════════╗       ║ ◆ Local runtime      ║
                     ║ ◆ Scout surfaces     ║       ║ canonical writer     ║
┌────────────────┐   ║ CLI + TUI + MCP      ║   ┌──▶║ route + run          ║
│ ◆ Operator     │ ┌▶║ one control plane    ║───┘   ║                      ║
│ or agent       │─┘ ║                      ║       ╚══════════════════════╝
└────────────────┘   ╚══════════════════════╝                   │
                                                                │
                                                                │
                                              ┌─────────────────┴─────────┐
                                              │                           │
                                              ▼                           │
                                  ╔═══════════════════════╗               ▼
                                  ║ ◆ Harnesses + mesh    ║      ┌────────────────┐
                                  ║ Codex · Claude · ACP  ║      │ ◆ Records      │
                                  ║ reachable peers       ║      │ durable        │
                                  ║                       ║      │                │
                                  ╚═══════════════════════╝      └────────────────┘
```

<!-- arc:control-plane:end -->

The runtime is the canonical writer of Scout-owned coordination records. Clients
submit commands through its APIs; they do not write its database or maintain a
competing registry. Harness transcripts remain observed source material, not
imported Scout conversation history.

The host side of phone pairing lives in `packages/pairing` as
`@openscout/pairing`. Its closed exports are `.`, `/runtime`, `/controller`,
`/terminal`, `/host`, `/http`, `/pair-requests`, `/lan-beacon`, `/web-handoff`
and `/artifacts`. Bun resolves source; ESM and types resolve the package's
compiled `dist`. Use `scout pair` as the terminal entry point.

The package is published to npm, and `@openscout/scout` bundles it. A standalone
controller build starts from `packages/pairing/src/pairing-runtime-controller.ts`,
which applies instance isolation before launching the controller. Importing
`/controller` supplies its function, not an automatically started process.

### Add a CLI extension

An extension adds a verb through an explicitly installed local artifact with
an `extension.json` manifest and an executable. Built-in verbs take precedence;
the CLI does not discover extensions by searching PATH. Extensions use the same
public runtime APIs as other clients.

See [Extensions](./docs/extensions.md) for an artifact example, installation,
completion, and help. CLI extensions do not require a web app or a UI composition
framework. `scout server` and `scout web` use a web client only when the separate
apps layer supplies one; neither command makes a web app part of the core.

## Work on Scout

```bash
git clone https://github.com/openscout-app/scout.git
cd scout
bun install
bun run --cwd packages/cli build
./packages/cli/bin/scout --version
```

For an experimental shared-runtime build, run `bun run build:aot`. Use the
same Bun binary to run a program, for example
`bun --aot-program-file node_modules/.cache/scout-aot/scout.aot --version`.
The build checks CLI version, mesh help, and both daemons' instance guards
without opening sockets. Dynamic imports, worker paths and native sidecars
are not fully verified. Use the regular build for installed services.

The source tree includes the packages above and native services in
[`crates`](./crates), including `scoutd`, the repository service, and the Rust
TUI. No private checkout is required to build or test the core.

Run package-local checks for the area you change. Run `bun run sync-exec:fence`
before submitting shell-execution changes. See [Contributing](./CONTRIBUTING.md)
and the [release guide](./docs/releases.md).

## Go deeper

- [Quickstart](./docs/quickstart.md)
- [Scout Swarms and Scout Boards](./docs/swarms.md)
- [Plays](./docs/plays.md)
- [Crew roles](./docs/crew.md)
- [MCP Apps and ADE plugins](./docs/mcp-apps.md) and [Plugins catalog](./plugins/README.md)
- [Hosted MCP setup](https://openscout.app/mcp) for remote clients
- [Hosted Chat MCP & Runtime Hub](./docs/hosted-chat-hub.md) and [Scout for Antigravity](./plugins/antigravity/README.md)
- [Vercel Board integration](./docs/vercel-board-guide.md)
- [CLI guide](./packages/cli/README.md)
- [Architecture](./docs/architecture.md) and [concepts](./docs/concepts.md)
- [Session search](./docs/session-search.md)
- [Coding-agent collaboration](./docs/coding-agent-collaboration-2026.md)
- [Public-source boundary](./docs/public-source-boundary.md)
- [Linux desktop integrations](./docs/linux-desktop.md) and [Omarchy launcher](./integrations/omarchy/README.md)
- [Agent integration contract & open harness standards](./docs/agent-integration-contract.md#harness-detection-and-open-standards)
- [Integration repositories](https://github.com/openscout-app)

## Open standards & credits

Scout's harness detection builds on open ecosystem standards rather than
requiring Scout-only markers. Thank you to [Rex](https://www.superlogical.com/rex/docs)
(Superlogical) for openly specifying OSC 7501 (Program Status) and OSC 7577
(Program Resume), and to the [AGENTS.md](https://agents.md) community for
championing the vendor-neutral [`AI_AGENT` / `AGENT`](https://github.com/agentsmd/agents.md/issues/136)
convention for coding agents.

## License

Apache 2.0. See [LICENSE](./LICENSE).
