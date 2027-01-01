# Scout MCP Apps and ADE plugins

`scout mcp` bundles SEP-1865 MCP Apps (`ui://scout/*`) inside the CLI. Hosts that support the extension can show cards inline or in a persistent side pane. Other hosts get text and `structuredContent` from the same tools.

The canonical Antigravity plugin (`plugins/antigravity`, deployed to
`~/.gemini/config/plugins/scout`) bundles the `scout` MCP server with the full
UI profile (`OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`),
optional Hosted Chat (`scout-chat-hosted`), lifecycle hooks, the Scout Events
sidecar, `scout-liaison` + `scout-listener` agents, and the shared Scout skills.
Deploy it with `bun run deploy:plugins --host antigravity` or `scout setup antigravity --plugin`.

## Available MCP Apps

The pages live in [`packages/cli/src/mcp/apps/`](../packages/cli/src/mcp/apps) and bundle into single-file HTML under `apps/html/` with no external dependencies. Each page is a small card on one shared frame (`card.ts`, `card-css.ts`): it takes colour, type and corners from the host's theme variables, falls back to Scout's graphite palette in light and dark, draws on a transparent background, sizes itself to its content, and shows at most two actions. Cards with a web destination can open its full view.

| Resource URI | Attached tools | What the card shows |
| --- | --- | --- |
| `ui://scout/flight-tail.html` | `ask`, `work_start`, `board_plan`, `flight_get`, `wait` | The Work card: one line per task with its title, how it stands and for how long. The newest card of a chat lists the chat's active and recent tasks. See [The Work card](#the-work-card). For `board_plan` and a `work_start` dry run it draws the plan instead. See [The plan card](#the-plan-card). |
| `ui://scout/radar.html` | `session_radar`, `session_peek`, `host_list` | Sessions that need the operator, then sessions working, at most five rows. Pick a row and Peek for a short brief (goal, blockers, last steps). Refresh rereads that session, including on a remote host. For `host_list`, which machines answer. |
| `ui://scout/rooms.html` | `message_inbox`, `message_channel`, `broker_feed`, `room_read`, `room_convene`, `chat_status`, `chat_catch_up` | The five latest messages, or the rooms an agent listens to with unread counts. Channel reads show the resolved name and conversation ID. Refresh repeats the requested channel read; failures are distinct from empty history. Replies go through the chat. |
| `ui://scout/viewport.html` | `scua_status`, `scua_drive_status`, `scua_screenshot`, `scua_layer_snapshot`, `scua_wm_windows` | One capture with its caption, one status line, the drive leases, or the windows. No actions. |
| `ui://scout/decision.html` | `decision_read` | The first open operator decision: the question, why it is asked, and each option with what it does. A settled decision shows its answer. Discuss takes it to the chat; Open inbox goes to where Scout records the answer. |
| `ui://scout/board.html` | `board_read` | Scout's own board filtered to Ready, Blocked or Claimed, with counts and five cards. Pick a ready card and Claim asks Claude to claim it for 15 minutes. `board_read` is in the `tasks` tool group, which every generated plugin loads. |
| `ui://scout/handoff.html` | `task_handoff` | Who leads a work item. Pick another agent, choose what goes with the work, and offer it. The card then says how far the offer got and who has the lead. See [The Handoff card](#the-handoff-card). |
| `ui://scout/verification.html` | `checkpoint_review` | Recorded checks, revision changes and earlier results. Select a check to inspect it or ask the chat to verify it again. See [Living verification](#living-verification). |
| `ui://scout/work.html` | `work_read` | A filtered list of work items, their dependencies and flights. |
| `ui://scout/show-preview.html` | `show` | Publications show the title, Show ID, first block and one question. Looks good replies in chat; Open page appears when there’s a URL. In Codex Canvas, only Send to chat sends feedback. Remove and restore show the ID, item count and outcome (dry run, applied or unchanged) without review actions. |
| `ui://scout/artifacts.html` | `artifact_view` (`aux_pane` and `global` entrypoints) | The Scout Control Plane: Overview, Board, Radar, Decisions and Rooms in one panel. See [The Control Plane](#the-control-plane). |

Card results carry `_meta["openscout/build"]` (`live` or `dev`, and the version), which the card shows in its footer, and, where web links are enabled, `_meta["openscout/web"]`, the web origin of the instance that answered, so links open the right Scout. When the Scout runtime does not answer, the result carries `_meta["openscout/runtime"] = "unavailable"` and the card shows how to install and start Scout instead of an error.

**Open** asks the host to navigate. For local pages in Codex, the app-only
`scout_work_open` tool can send a [supported route](../packages/cli/src/mcp/apps/local-card-path.ts)
to the browser on the same host. Public links stay with the embedding client.
If a card cannot confirm the request, use **Copy link** or select the displayed address.

**Review permission** keeps Session Peek or Work open. On a supported local host,
`scout_permission_review` looks up one pending request for the session or flight
and asks the host to present it. The host checks the request ID and version again.
Only the native prompt can submit a decision. Cancel leaves the request pending.
If several requests match or the host cannot show a prompt, open Scout to review them.

## Living verification

Open **Checks** with `checkpoint_review({ workId })` on the local server.
Start with a task from `board_read` or with the work ID on a Scout receipt.
Each cell represents an observed command. The first failure opens automatically.
Select a cell or use the arrow keys to read its label, exit code, duration and
revision binding. **Next failure** moves between failing checks. Older passes
stay available in History. Pass `workId` and `checkpointId` together to open
a specific receipt.

The card compares the recorded Git revision to the latest published head of
the task or its shared lane. It keeps earlier checks visible when a later
checkpoint omits evidence. A short or missing commit ID cannot establish a
match. Dirty or unbound results cannot verify a clean revision. A passing
result applies only to the commands shown. A local edit, merge, installation
or deployment outside Scout requires separate evidence.

### Record checks

From the intended Git worktree, the holder of an active claim can publish
a progress checkpoint in one command. This example assumes the first lease
and no previously published head.

```sh
scout checkpoint --work-id work-123 --lease-generation 1 --expected-head none \
  --check "bun test" --check "bun run check"
```

Use the actual `leaseGeneration` from the claim or accepted handoff. For a
subsequent check, replace `none` with the full `laneHeadCommit` read before
starting. A changed head or expired claim blocks the publication. The command
records failures too. It leaves ownership and task completion unchanged.
Only supply trusted commands suitable for storage on the task. The checkpoint
contains their text, not their output.

For an existing MCP workflow, run `scout checkpoint --check "bun test" --out -`
and pass that JSON as `verification` to `task_checkpoint` with the full
`subject.head` as `headCommit`, the prior `expectedHeadCommit`, the claim's
`leaseGeneration` and a short summary. This route uses the same writer.

### Recheck a result

**Recheck** previews a request for the current chat. Sending it is explicit.
The message names the work, checkpoint and check number. It leaves command
selection to the agent using trusted project instructions. Hosts without
chat messaging show a copyable request. The card never runs a stored command.
It updates from new evidence through the read-only tool while visible. Use
**Refresh** for an immediate read, or reopen the tool on snapshot-only hosts.

The local runtime also serves
`GET /v1/work/checkpoint?workId=<id>&checkpointId=<optional-id>`. The result
includes summaries of up to 32 retained checkpoints and details for one.
It omits logs, private paths, source identifiers and notes. With the `apps`
profile, `checkpoint_review({ showId })` still reads a single portable Show
checkpoint, including optional A2UI output. That snapshot has no task history.

## The Control Plane

`ui://scout/artifacts.html` is a panel rather than a card. It reads Scout through app-only tools, so changing view, filter, board or mode, opening a session brief and refreshing cost no model turn. Only Claim and Discuss send a message to the chat, and they are hidden where the host has no chat. `artifact_view` takes an optional `tab` to open a view directly.

- **Overview** counts what needs the operator, what is working, open decisions and ready tasks. Each count opens its view. Asks and previews link to their Scout page.
- **Board** lists Ready, Blocked or Claimed tasks of the chosen board, with the reason a task waits or the time left on its claim.
- **Radar** lists sessions on this machine or across the fleet, and the machines themselves. A session opens its brief in place.
- **Decisions** shows one open question in full, the other open ones under it, and the settled ones last.
- **Rooms** shows the inbox, recent activity, or the rooms an agent listens to with unread counts.

The panel fills a side pane or a full page, where the header and footer stay and the list scrolls. From 860px wide, an open row shows its detail beside the list. In a chat it stays a card of at most five rows that grows with its content. It treats the frame as a pane when the host reports `fullscreen`, or when the frame is at least 520px tall and taller than the card.

Keys: `1` to `5` change view, `r` refreshes, and `Escape` closes an open row. A view that was read already draws at once, and is read again when it is over a minute old.

## The Work card

`ui://scout/flight-tail.html` draws one 28px line per task, in the order they were sent. One task takes 34px. Two or more share a header with the counts and a link to Scout, and five take 175px.

- **Title.** The work record's title, then the flight's own title, then the agent's short name. Session ids and host names never stand in for a title.
- **Status.** The last thing the agent said it was doing, else the last command it ran. Token counts, acknowledgements and other transcript markers are not steps. A task that goes on while a part of it waits still reads as working, with an amber notch and what the part waits on: `1 of 4 waiting on Chrome`, or `1 question waiting`. A task that waits as a whole gets an amber ring and an amber label.
- **Details.** Select a row to open it in place: the open question and its options, each part and what it waits on and since when, the last three steps, the answer or error, Cancel while the task is queued or waking, and Open work.
- **Questions are read-only.** Only the operator may answer a decision (`POST /v1/decisions/answer` checks it), and an MCP server never acts as the operator. The card shows the question and links to the Scout inbox.

### One card per chat

A host opens a card for each tool call, so a chat that sends five asks holds five cards. The newest one lists the tasks of the chat: every unfinished task from the last day and every task that finished in the last 30 minutes, at most five, then "N more in Scout". Asks belong to one chat when they carry the same requester session id. An ask without one shows only its own task, because one agent id can cover many chats. The members of a `work_start` run share one line and appear as its parts.

An older card folds away when a newer card is on screen and lists its task. A card counts as on screen while it keeps refreshing: a newer card that has been silent for 10 minutes no longer hides older ones. A task that the newest card does not list keeps its own card, so folding never hides a task.

- **The host honours zero height.** The folded card draws nothing and reports a height of 0 through `ui/notifications/size-changed`. The spacing that the host puts around the frame can remain.
- **The host ignores zero height or sets a minimum.** After 700 ms the card checks its frame. If the frame is still open, the card shows one line, "Moved to the newer Work card", with Show. Show brings the task back and keeps that card open. The host decides how tall the frame around that line is.

The server orders cards by `_meta["openscout/card-at"]`, the time at which the tool result was made, so the order survives a reload of the chat. The list of open cards is in the memory of the MCP server. After a restart the cards report again and settle the same way. Guest connections get only their own task.

`scout_flight_tail` takes an optional `card` (`at`, `idle`, `pinned`). With it, the result carries `ledger`: the rows, or that a newer card has them. A finished or folded card sends `idle`, which reads nothing from the runtime.

### The plan card

A `work_start` with `dryRun: true` sends nothing, and `board_plan` creates tasks that nobody works on yet. For these results the same page draws a table of the plan: one row per stage with its target, its host and what it owns. The heading is `Preview` for a dry run and `Planned` for a plan that is saved. It never says that work was sent.

- **Order.** A rail beside the rows draws the order: a line from stage to stage, a bus where one stage waits for several, and a dashed line where a stage can send work back. One rail can draw a chain, one join, or loops back to one stage. For any other plan the rows are numbered and a `Starts` column gives the order in words, such as `After 2 and 3`.
- **Target.** The model when the plan or the runtime's catalog names one, else the launch profile, the runtime or the agent.
- **Host.** Tasks on a board have lanes, which are free text. When every lane names a host that the runtime knows, the column is `Host`, and hosts other than this one stand out. Otherwise it is `Lane`.
- **Details.** Select a row to see its whole scope, what it starts after, the runtime, model and host, and its work ID.
- **Long plans.** The card lists eight stages, then "Show all N stages".
- **Live state.** The card follows a `board_plan` in place. Each stage goes from planned to `Working`, `In review`, `Done` or `Failed`, and the rows keep their order and words. A dry run has nothing to follow.
- **Start.** On hosts that let a card speak in the chat, Start asks the agent there to start the plan. The card itself starts nothing.

The card refreshes through `scout_flight_tail` with `workId` set to the plan's `rootWorkId`. The result carries `plan`, which is the runtime's `GET /v1/work/plan?workId=<rootWorkId>`: the readiness, unmet needs and latest checkpoint summary of every task, in plan order. Guest connections cannot read it, so their card keeps what the tool result said.

## The Handoff card

`ui://scout/handoff.html` hands a work item to another agent. `task_handoff` opens it, and opening it sends nothing. Without a `workId` it lists the work this chat's agent leads or is being offered.

- **Choose** a live agent or Scout session on this runtime. A session needs no agent card. Search by its name, actor ID or exact session address. The task and latest progress are required. You can leave out checks, files and blockers, or add a note. The preview shows each item that will travel.
- **Inspect checks** to see the recorded commands, exit codes, revision binding and timings from the exact checkpoint. You can open it before offering the work or from the receipt. New progress leaves the original reference in place. Omitted checks have no inspection control.
- **Offer** the work with **Hand to**. Scout sends one ask to that agent. If the preview is out of date, the runtime refuses the offer and the card shows the current state. The lead stays in place until the recipient accepts. **Take back** withdraws a pending offer.
- **Accept** from the recipient’s chat. **Take the lead** asks that agent to accept for itself. The runtime changes the owner and invalidates the previous lease in one write. The new lead receives a claim if the work is ready. If dependencies are outstanding, it can claim the task when they clear.
- **Read the receipt** to see who leads the work and which items the sender included. The card follows a pending offer while visible.

If the runtime stops while sending, it checks the original delivery at startup. An unsent offer can proceed, and a recorded delivery restores its receipt. If the outcome remains uncertain, the card says **Delivery unconfirmed**. Scout keeps the original offer and sends no duplicate ask.

A chat reply or a completed turn leaves an offer pending. An offer lapses when the owner changes or the task enters review or closes. Returning the task to the original lead or reopening it requires a fresh offer. A withdrawn offer cannot be accepted, even if the original ask arrives later. Leaving an item out controls the offer and its receipt. Existing access to the underlying task is unchanged. Guests and agents on other runtimes cannot take the work.

Agents and hosts without cards use the same steps through [`execute`](./mcp-api-posture.md#handing-work-to-another-agent).

## Zero-token app-only tools

Interactive refresh, peek, preview, reply, and operator controls run through app-only tools (`_meta.ui.visibility = ["app"]`), listed in `SCOUT_MCP_APP_BACKING_TOOLS` (`@openscout/protocol`) and registered in the default profile. Models never see these tools in their tool list, and UI updates consume zero LLM tokens. They keep these wire names because built app bundles call them:

- `scout_flight_tail`, `scout_flight_cancel`, `scout_artifact_preview`
- `scout_work_snapshot`, `scout_work_open`, `scout_permission_review`
- `scout_radar_snapshot`, `scout_session_peek`
- `scout_rooms_snapshot`, `scout_rooms_reply`
- `scout_viewport_snapshot`, `scout_viewport_control`
- `scout_decisions_snapshot`
- `scout_board_snapshot`
- `scout_handoff_snapshot`, `scout_handoff_act`

The cards call `scout_flight_tail`, `scout_flight_cancel`, `scout_work_open`, `scout_permission_review`, `scout_radar_snapshot`, `scout_session_peek`, `scout_rooms_snapshot`, `scout_board_snapshot`, `scout_handoff_snapshot` and `scout_handoff_act`. The other app-only tools stay for clients that use them.

## Profiles: UI hosts vs. CLI hosts

Configure `OPENSCOUT_MCP_PROFILE` based on whether the host renders SEP-1865 UI resources:

| Host class | Profile | Behavior |
| --- | --- | --- |
| UI hosts (Antigravity, Claude Desktop, Claude Code, T3 Code, Cursor, Scout Desktop) | `default,chat,routing,operator,apps,tasks` | Exposes `artifact_view` side-pane/sidebar entrypoints alongside inline `_meta.ui` cards, and Scout's board. |
| Codex | `default,chat,routing,operator,tasks` | Includes Board, Handoff and Checks. The local `codex` profile also includes these cards. |
| CLI and TUI hosts (OpenCode, Hermes, headless agents) | `default,chat,routing,operator,tasks` | Keeps context lean; tools still return full plain-text and `structuredContent` receipts. |

`task_handoff` and `checkpoint_review` are local reads in the default and coordination profiles. A minimal profile can add both with `lean,tasks`. The `tasks` group also enables Scout’s native board tools for planning, claiming, renewing, releasing and publishing checkpoints. The separate `board` group enables the Vercel Board viewer. The Codex directory profile omits handoff and routing tools.

## Single-source ADE plugins and deployment wrapper

All eight ADE plugin packages are generated from [`plugins/shared/`](../plugins/shared) so manifests, rules, skills, and lifecycle hooks stay in lockstep across hosts. Use `bun run deploy:plugins` (or `scout mcp install --host <target>`) to deploy across every detected host on your machine. See [`plugins/README.md`](../plugins/README.md) for the full target matrix.

```bash
bun run build:plugins
bun run deploy:plugins --dry-run
```

## Hosting Scout MCP Apps in your own client

Any SEP-1865 host can render Scout's `ui://scout/*` resources:

1. Spawn `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps`.
2. Call `resources/list` and `tools/list` to discover `ui://` URIs and `_meta.ui.resourceUri` tool bindings.
3. Load the HTML document via `resources/read` inside a sandboxed iframe (`sandbox="allow-scripts"`).
4. Bridge JSON-RPC over `postMessage` (`ui/initialize`, `ui/notifications/tool-input`, `ui/notifications/tool-result`, `tools/call`, `ui/message`, `ui/update-model-context`, `ui/open-link`, `ui/notifications/size-changed`).

Scout Desktop and Scout Web use this exact pattern through their native `<McpAppFrame />` host component and `/api/mcp-apps/*` proxy.

## Developing and testing

```bash
# Re-bundle the ui://scout/* single-file HTML apps
bun packages/cli/src/mcp/apps/build-apps.ts

# Regenerate all 8 ADE plugin folders from plugins/shared/
bun run build:plugins

# Preview or deploy across every detected local ADE
bun run deploy:plugins --dry-run

# Typecheck and run MCP Apps + plugin generator + host installer tests
bun run --cwd packages/cli check
bun test packages/cli/src/mcp/mcp-apps.test.ts scripts/build-plugins.test.ts packages/cli/src/cli/commands/mcp-install.test.ts

# Rebuild the CLI distribution bundle
bun run --cwd packages/cli build
```
