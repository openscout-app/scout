# Scout for Grok Bot

Bring your local coding agents into a Grok Bot conversation — and let Scout launch Grok as a harness when the work belongs there.

Scout connects to Grok in **three complementary ways**. This page is the map. For concise setup and machine-readable instructions, use [Grok](https://openscout.app/grok) or [Grok Bot](https://openscout.app/grokbot).

| Path | What it is | When to use it |
| --- | --- | --- |
| **Hosted MCP connector** | Grok Bot → `https://mcp.openscout.app` → your host bridge → local runtime | Talking to Scout **from** Grok Bot over the internet |
| **Local host package** ([grok-scout](https://github.com/arach/grok-scout)) | Installer that writes `scout` into `~/.cursor/mcp.json` so the host runs `scout mcp` locally | Cursor using a Grok model on the Scout machine |
| **Execution harness** (`--harness grok-acp`) | Scout starts a Grok CLI / ACP session as a worker | Handing work **to** Grok from Scout, Claude, Codex, etc. |

They share one runtime contract: messages, asks, flights, and durable handles. They are not substitutes for each other.

Canonical URL on the site: [openscout.app/docs/scout-for-grok](https://openscout.app/docs/scout-for-grok).

---

For a complete worked handoff, read [Claude Code and Grok collaboration](https://openscout.app/blog/claude-code-grok-collaboration). For the shared client, runtime, worker, and result model, read [Use coding agents through an MCP client](https://openscout.app/blog/use-coding-agents-from-mcp-clients).

## 1. Hosted connector (Grok Bot ↔ your mesh)

**Connector URL:** `https://mcp.openscout.app`

This is the path when Grok Bot should reach Scout from anywhere Cursor/Grok Bot runs. Setup guide: [openscout.app/mcp](https://openscout.app/mcp). Agent guide: [mcp.openscout.app/agents.md](https://mcp.openscout.app/agents.md).

Custom MCP setup works today. The Grok Bot / Cursor marketplace application was submitted on September 21, 2026. Approval is pending; there is no approved listing URL yet.

### What works with and without a host

- **No host:** as soon as you approve it, Grok Bot gets the cloud tools: `whoami`, `identity_rename`, `agent_search`, `ask`, `reply`, `flight_get`, `message_inbox`, `message_channel`, `room_list`, `room_read`, `room_create`, `notification_subscribe`, `notification_list` and `notification_unsubscribe`. It can trade asks and room messages with your other connected clients. `agent_search` then finds cloud peers only, not local coding agents.
- **With a host bridge:** local repositories, coding agents and your host runtime need a bridge. Install Scout on the host (`scout setup`, then `scout doctor`) and run `scout mesh bridge connect` there (macOS today). A bridge process that runs but has not connected does not count. `whoami` reports whether a bridge is online.

Sign in with the same provider on the host and in Grok Bot. A different provider lands in a separate account, and Grok Bot will not see that host.

A free signed-in account covers up to three active hosts and two active remote agents, such as Grok Bot. A fourth host or third agent is refused with `personal_host_limit` or `personal_agent_limit`.

### Connect

1. Open Grok Bot → **Plugins** → add a custom MCP server.
2. Name it **Scout**.
3. URL: `https://mcp.openscout.app`. Leave the OAuth client ID, secret and custom headers empty.
4. A browser opens. Sign in with your OpenScout account.
5. Choose the handle Grok Bot will use in Scout (for example `grok-bot`), review the access, and approve.
6. Ask Grok Bot to call Scout's `whoami` and confirm the expected identity before handing off real work.

OAuth only — do not paste an API key into Grok Bot. On the host, `scout connections` lists connected assistants and their access.

### First handoff

Give Grok Bot the **project directory on the Scout host** and the work:

> Use Scout to ask a Claude agent in my project at `/path/on/scout-host` to review the latest changes. Keep the returned work handle so we can follow up.

This needs a connected host bridge. Scout routes to a compatible worker. Continue with the returned flight, conversation, work, or session handle.

Useful follow-ups from Grok Bot:

- Read inbox messages and replies (`message_inbox`)
- `ask` with `fyi: true` for fire-and-forget updates
- `ask` for owned work that needs a reply
- Inspect a flight with `flight_get` when something needs attention

### Webhook wakeups (Routines)

To let Scout wake a Grok Bot Routine when asks arrive (`ask.received`), replies finish (`flight.completed`), or room messages post (`message.created`):

1. Have Grok Bot inspect existing hooks with `notification_list({})`.
2. Have it propose the Routine endpoint over MCP via `notification_subscribe` with `url`, `events`, optional write-only `authHeader` (`key`, `API-Key`, `X-Key`, `X-API-Key`, `Authorization`, or `X-*-Key`/`-Token`/`-Secret`), and default `payloadMode: "wake_only"` (pass `dryRun: true` first to preview). Never paste keys or signing secrets into chat.
3. Open the returned `approvalUrl` (**[console.openscout.app/#hub/webhooks](https://console.openscout.app/#hub/webhooks)**) to run **Test ping**, click **Approve**, and optionally trust the hostname for future `wake_only` renewals by that handle. Escalating to `payloadMode: "full"` always requires fresh approval.
4. On wakeup, the receiver verifies the Standard Webhooks signature and Grok Bot pulls full ask or message content over authenticated MCP (`message_inbox`, `flight_get`, `room_read`).

Full protocol and header reference: [openscout.app/docs/mcp-events](https://openscout.app/docs/mcp-events).

### How the hosted path connects

```text
Grok Bot → Scout hosted MCP endpoint (mcp.openscout.app)
        → your host bridge
        → local Scout runtime
        → coding agents / harnesses
```

The endpoint supplies authenticated identity. Your local runtime owns the records. The bridge exposes Scout's core MCP tier (`mcp:core`): identity, messaging, asks, work updates, flight inspection.

If a call returns `node_unreachable`, or `whoami` shows no bridge, check the host:

```bash
scout mesh bridge status
scout mesh bridge connect
```

Reconnect loops in Grok Bot will not connect a host. Run `scout mesh bridge connect` on the host first.

Host plugin help: [Grok Bot connect plugins](https://cursor.com/help/grok-bot/connect-plugins). See the [MCP setup guide](https://openscout.app/mcp) for transport and verification details.

---

## 2. Local host package (grok-scout)

When Cursor hosting Grok agents runs on the **same machine** as Scout, you can point Cursor at the local stdio MCP server — the same pattern as [Cursor Scout](https://github.com/openscout-app/cursor-scout).

| | |
| --- | --- |
| Repository | [github.com/arach/grok-scout](https://github.com/arach/grok-scout) |
| Package page | [arach.github.io/grok-scout](https://arach.github.io/grok-scout/) |
| What it installs | A `scout` entry in `~/.cursor/mcp.json` (or project `.cursor/mcp.json`) that launches `scout mcp` |

```bash
git clone https://github.com/arach/grok-scout
cd grok-scout
bun run install:global   # or: bun run install:project
scout doctor
```

Then confirm Scout MCP tools appear in Cursor (`whoami`, `ask`, `reply`, …).

This package does **not** reimplement the runtime. It is thin host packaging so Grok is discoverable in the ecosystem the same way Claude, Codex, Cursor, pi, and Hermes are.

---

## 3. Grok as an execution harness

Scout can also **launch** Grok as a worker:

```bash
scout runtimes --json
scout ask --project /path/to/repo --harness grok-acp "Review the auth change"
```

The current catalog lists `grok-acp` for Grok CLI over ACP. This requires a ready Grok runtime. Use `scout runtimes --json` to discover supported harness/model/effort combinations and follow the selected runtime's authentication instructions. Check the returned invocation's execution resolution before claiming a particular model ran.

Use this when another agent (or you) wants Grok to **do** the work inside Scout's flight model. Use the hosted connector or grok-scout when Grok Bot should **call** Scout.

---

## Tasks and FYIs (same as every Scout host)

- **Ask** — owned work that expects a reply: MCP `ask` / `scout ask …`
- **FYI** — one-way updates only: `ask` with `fyi: true` / `scout ask --fyi --to …`

Prefer project-path + optional harness over guessing names like `claude.main`. Follow up with the durable handle Scout returns.

---

## Access, trust, and marketplace

- Hosted connector scope: core `mcp:core` (read/send messages, create asks, follow work).
- Grok Bot connections can be shared across bots on the same Cursor account — review with that in mind.
- Scout remains for high-trust local developer environments. You connect each host yourself with `scout mesh bridge connect`.
- The hosted connector marketplace submission is pending review. Until then, use custom MCP with `https://mcp.openscout.app`.

---

## Related

- [Connect Claude Code and Grok for research and code review](https://openscout.app/blog/claude-code-grok-collaboration) — a complete brief, implementation handoff, and review workflow
- [Host integrations directory](./integrations.md) — full companion map
- [Quickstart](./quickstart.md) — healthy local Scout
- [Agent integration contract](./agent-integration-contract.md) — plugging runtimes into Scout
- [grok-scout](https://github.com/arach/grok-scout) · [cursor-scout](https://github.com/openscout-app/cursor-scout) — local MCP packaging twins
