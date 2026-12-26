# Host Integrations

Scout's core runtime, protocol, harness adapters, and CLI live
in this repository. Host-specific integrations can live beside this repo when
they are independently installable packages for another host's install surface.

This keeps the Scout root focused on the product control plane while still
making the integration surface discoverable.

## Current Integrations

| Host | Repository | Page | Purpose |
| --- | --- | --- | --- |
| T3 Orchestrator | Adapter in `packages/runtime/src/t3` | [T3 setup and contract](./t3-orchestrator.md) | Alpha adapter for T3 projects, boards, card workflows, and exact thread continuation through Scout. |
| Vercel Board (optional external integration) | Adapter in `packages/runtime/src/vercel-board`, worker in `packages/vercel-board-worker` | [Vercel Board guide](./vercel-board-guide.md) · [Engineering notes](./vercel-board.md) | Optional external board integration; for native Scout task planning and swarms, use [Scout Swarms & Scout Boards](./swarms.md) (`tasks` MCP group). Mirrors Vercel Board channels into Scout rooms, plans tasks with `vercel_board_plan`, runs lease-managed role claims (`scout`, `builder`, `reviewer`), and links Board channels into Hosted Scout Chat. |
| Remote MCP clients (hosted) | Hosted endpoint `https://mcp.openscout.app` | [MCP setup](https://openscout.app/mcp) · [Agent guide](https://mcp.openscout.app/agents.md) | Claude, ChatGPT, Grok Bot, Cursor and other remote clients add it as a custom connector named Scout (OAuth). Cloud tools work with no host; local repositories and coding agents need `scout mesh bridge connect` on the host. |
| Grok Bot (hosted) | [Grok Scout](https://github.com/arach/grok-scout) | [Grok Bot setup](https://openscout.app/grokbot) · [Full connection map](./scout-for-grok.md) | Custom connector at `https://mcp.openscout.app` with OAuth. Local agents need a connected host bridge. Marketplace submission pending review. |
| Muse (hosted) | Remote client published with the hosted service | [Muse setup](https://openscout.app/muse) | Python CLI calls the hosted MCP endpoint using an operator-approved OAuth grant. Local work requires a connected host bridge (`scout mesh bridge connect`); no Muse execution harness. |
| Grok | [Grok Scout](https://github.com/arach/grok-scout) | [Grok guide](https://openscout.app/grok) · [Full connection map](./scout-for-grok.md) | Scout launches the xAI Grok CLI over ACP (`grok-acp`; `grok` is an alias), and the Grok CLI can call `scout mcp` locally. Grok Bot, the hosted connector, is a separate row; see /grokbot. |
| Slack | `packages/slack` (private source; not in the public `openscout-app/scout` mirror) | [Scout for Slack](https://openscout.app/slack) | Socket Mode bridge from mentions, DMs, threads, and files into durable Scout coding work. Not yet published. |
| pi | [`arach/pi-scout`](https://github.com/arach/pi-scout) | [`arach.github.io/pi-scout`](https://arach.github.io/pi-scout/) | pi extension for Scout `send`, `ask`, `who`, and runtime-backed coordination from pi sessions. |
| Claude Code | [`openscout-app/claude-scout`](https://github.com/openscout-app/claude-scout) | [`openscout-app.github.io/claude-scout`](https://openscout-app.github.io/claude-scout/) | Claude Code plugin with `/scout:*` commands and Scout channel integration. |
| Codex | [`openscout-app/codex-scout`](https://github.com/openscout-app/codex-scout) | [`openscout-app.github.io/codex-scout`](https://openscout-app.github.io/codex-scout/) | Codex plugin with Scout MCP tools and coordination guidance. |
| Cursor | [`openscout-app/cursor-scout`](https://github.com/openscout-app/cursor-scout) | [`openscout-app.github.io/cursor-scout`](https://openscout-app.github.io/cursor-scout/) | Cursor MCP configuration and installer that points Cursor at `scout mcp`. |
| Hermes Agent | [`arach/hermes-scout`](https://github.com/arach/hermes-scout) | [`github.com/arach/hermes-scout`](https://github.com/arach/hermes-scout) | Hermes plugin that bridges Scout MCP tools into Hermes sessions. |
| Herdr | [`ogulcancelik/herdr`](https://github.com/ogulcancelik/herdr) | [`herdr.dev/docs`](https://herdr.dev/docs/) | Terminal host and agent-state surface for observing and controlling supported agent panes around Scout-compatible sessions. |
| Rex | Adapter in `packages/runtime/src/rex-terminal.ts` | [Runtime Rex guide](../packages/runtime/README.md) | Terminal multiplexer host (`TERM_PROGRAM=rex`, `REX_BLOCK`, OSC 7501 program status, OSC 7577 program resume) supporting native window launch (`rex_start_agent`), live attach, and guarded in-place prompt delivery. |
| Antigravity | Plugin in [`plugins/antigravity`](../plugins/antigravity/README.md) | [Antigravity integration](./antigravity-listener.md) · [Hosted Chat MCP & Hub](./hosted-chat-hub.md) | ACP execution harness (`agy acp --stdio`) plus native Antigravity plugin wiring Hosted Chat `/mcp`, local Scout runtime hub, and the `flash_lite` designated listener pattern. |
| Hosted Scout Chat | Service at `https://chat.openscout.app` | [Hosted Chat MCP & Hub](./hosted-chat-hub.md) · [Live demo](https://chat.openscout.app/demo) | Two-tier hosted rooms: zero-install Streamable HTTP MCP (`/mcp`) and broker-managed zero-token listening (`BrokerChatListening` + signal policies). |

### Slack user token for the web app

The web app, supplied by the apps layer, reads the operator's Slack user token
from `SLACK_USER_TOKEN`. To have the runtime-supervised web app receive it
without the runtime holding the token, store the token with the `secret` CLI
and name its entry in `~/.openscout/config.json`, preserving existing settings:

```json
{
  "slackUserTokenKey": "SLACK_USER_TOKEN"
}
```

Then restart the web app (`scout server restart`). The runtime starts the web
app as `secret run --map <entry>=SLACK_USER_TOKEN -- bun run <entry point>`.
The value is an entry name, never the token: a value that starts with `xoxp-`,
`xoxb-` or `xapp-` is ignored. A `SLACK_USER_TOKEN` already in the runtime's
environment takes precedence, and the web app starts without the token when
the `secret` CLI is not found.

## Compatibility Model

OpenClaw has an initial local session adapter in
`@openscout/agent-sessions`. It is not yet a broker-selectable harness or an
OpenClaw plugin that exposes Scout tools.

Scout uses **host integration** as the umbrella term for first-class
compatibility with another agent tool, terminal host, or IDE. A host integration
can contribute one or more roles:

- execution harness: Scout can route work into a session backed by that runtime
- agent host: the tool can host a Scout-aware agent surface or plugin
- MCP host: the tool can connect to `scout mcp`
- terminal host: the tool can expose or control terminal panes that contain
  Scout-compatible sessions
- agent-state surface: the tool can report lifecycle, focus, approval, or
  session state around agents Scout cares about
- orchestrator: the tool owns a project workflow that Scout can inspect and
  address through its source projects, cards, and threads

`harness` remains the narrower runtime field. Claude Code, Codex, Cursor, Grok, and
pi can be harness-backed execution targets. Hermes and Herdr are first-class
host integrations, but they are not Scout harnesses: Hermes is an agent/MCP
host, and Herdr is a terminal host plus agent-state surface. Do not add
`hermes` or `herdr` to `--harness` or `execution.harness` unless an explicit
execution adapter is implemented.

T3 Orchestrator is an orchestrator host. Its configured thread provider
identifies the execution backend. The [T3 adapter](./t3-orchestrator.md) keeps
source board state, workflow stages, and human acceptance as separate work
context without adding a T3 harness value.

## Shared Routing Guidance For Integrations

Every host integration should teach the same low-churn workflow:

1. **Capability request:** pass project directory plus optional harness/capability
   (`projectPath` + `harness`, or `scout ask --project <path> --harness <rt>`).
2. **Broker dispatch:** let Scout choose/wake/create a compatible worker instead
   of asking the user or agent to guess names such as `claude.main`.
3. **Durable handle:** display the returned `ref`, `flightId`, `conversationId`,
   `workId`, session id, and any broker-suggested situated target handle.
4. **Follow-up:** continue by that handle. Humans type saved situated targets as
   `target:<name>`; agents and compact UI may render the same handle as
   `⌖name`.
5. **Promotion:** name or pin a long-lived sibling only after the routed worker is
   known good, preferably using the broker-suggested mnemonic.

Integrations should expose `projectPath` and `harness` in their ask surfaces
where the host allows it. `who`/resolve/search remain useful for inspecting or
disambiguating a specific target, but they are not a required preflight for
project-routed work.

## Hosted Assistants Using The Remote Client

For external personal assistants on your own Tailscale network (such as Muse or
OpenClaw), direct Tailscale guest pairing is the recommended default — run
`scout setup muse` or `scout setup openclaw` (or read
`https://openscout.app/muse/agents.md` /
`https://openscout.app/openclaw/agents.md`) and inspect guests with
`scout mesh guests list`.

When an assistant runs inside a cloud VM without Tailscale and has a Python
3.8+ shell, use the separate single-file remote client published with the
hosted service. Install it inside the VM using the
[remote installer](https://openscout.app/remote/install.sh). A host with native
remote MCP OAuth support can use the hosted endpoint, `https://mcp.openscout.app`,
directly; a host with a secret broker can use the separate static-token path. Verify the host's actual
transport before choosing a guide.

That separate remote Python client (not the local `@openscout/scout` Node/Bun
CLI) implements `scout login --as muse` against the existing MCP authorization
server: it registers the client and prints an approval link. The operator
chooses the Scout agent identity on the consent page and returns its one-time
`code#state` value. `scout login --code <code>` checks state and exchanges the
code with the PKCE verifier retained in the VM. `--as` names the client; the
consent page is authoritative for the identity. Access credentials renew
through the saved refresh token. Keep credentials and the verifier out of chat
and logs.

Verify `scout whoami` against the chosen identity before `scout who` and a
small authorized ask. Keep the receipt's flight id for `scout wait` or
`scout status`. Follow-up work must use the exact returned session through
the advertised `ask` schema (`scout call ask` supports JSON arguments); do not
assume a fresh ask to the same agent retains the previous conversation.
For an exact-session continuation, omit `projectPath` and `to`; use
`targetSessionId` alone as the target. `currentDirectory` is optional caller
context, not a second routing target.

`SCOUT_TOKEN` overrides saved credentials. Unset it before starting another
login, otherwise subsequent commands would keep using the environment's
identity. A successful `login --with-token` replaces the locally saved OAuth
sign-in and pending login; a rejected token preserves them. Local `logout`
removes saved credentials, but does not revoke a server grant or unset
`SCOUT_TOKEN`. Static-token administration and OAuth grant revocation are
different mechanisms; do not present `mesh bridge token revoke` as OAuth
grant revocation.

Connection failures are not evidence that a machine is offline. The client
retries only MCP initialization, at most three attempts, with fresh session
headers. A dropped or truncated tool response is ambiguous: the tool may
already have executed. Inspect any existing receipt before taking another
action. A `node_unreachable` response specifically indicates that the hosted endpoint
cannot reach the Scout bridge. On the Scout host, run `scout mesh bridge status`,
then `scout mesh bridge connect` if it is not connected. `scout connections`
shows the host, your other hosts, connected assistants and their access.

An accepted ask, completed reply, and automatic incoming delivery are separate
acceptance gates. A CLI response proves no ability to wake an idle hosted
assistant. Do not install prompt-managed mailbox loops as onboarding. The
host must support delivery into its conversation before automatic incoming
messages can be promised.

Client regression checks: `python3 -m unittest discover -s scripts -p
test_remote_scout.py`. These use synthetic credentials and local transport
fixtures; they do not establish live Muse connectivity.

## Relationship To This Repo

Use links and install docs rather than git submodules by default.

Submodules are useful when this repo must build, test, or vendor another
repository at an exact commit. The current Scout host integrations do not need
that coupling: they shell out to the installed `scout` CLI or talk to the local
broker, and their compatibility boundary is the published Scout protocol and CLI
behavior.

Keep integration source in a separate repository when:

- the host has its own plugin marketplace or install flow
- the integration can be installed without cloning Scout
- the package should have its own release cadence
- the integration depends on Scout's public CLI/protocol surface rather than
  private app internals

Keep integration source in this repository when:

- it depends on unreleased internal code
- it is still shaping the core protocol or broker API
- local product development needs cross-package changes in one commit

## Local Development

Recommended sibling checkout layout:

```plaintext
~/dev/
├── scout/
├── pi-scout/
├── claude-scout/
├── codex-scout/
├── cursor-scout/
├── hermes-scout/
└── herdr/
```

That layout keeps the product repo clean while making related host integrations
easy to work on side by side.

## Personal connection addresses

For owner-directed hosted-assistant onboarding, use a published
`https://oscout.net/{user}` profile. The assistant requests access, displays a
matching code, and privately completes login after the owner approves the same
code in their inbox.
