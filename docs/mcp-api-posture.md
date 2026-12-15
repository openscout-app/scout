# Scout MCP API posture

Scout uses two verbs for task communication: `ask` and `reply`. The user-facing
noun is **task**. Internal records remain invocations, flights and work items.

## Choose a local tool profile

Both `scout mcp` (stdio) and `scout mcp serve` (shared HTTP) register **54
tools by default**. Unregistered tools are absent from `tools/list` and cannot
be called. A profile selects tools; it does not grant runtime permissions.
Opting into a group does not add it to Claude's default tool allowlist.

| Default tools | Use |
| --- | --- |
| `whoami`, `feedback_send`, `host_list`, `agent_search`, `agent_resolve` | Identify the sender, file Scout feedback, and find a machine or recipient. |
| `ask`, `reply`, `current_reply_context`, `flight_get`, `wait` | Start, answer or follow a task. |
| `message_inbox`, `message_channel`, `broker_feed`, `attachment_read`, `show` | Read recent broker context, inspect inbound attachments, and publish visuals on the project canvas. |
| `room_convene`, `room_convene_status`, `room_read`, `room_say` | Convene and participate in multi-agent rooms. |
| `session_attach_current`, `session_radar`, `session_peek` | Bind the current session to a Scout address and inspect live sessions read-only. |
| `scua_*` (32 tools: `scua_browser_*`, `scua_status`, `scua_drive_*`, `scua_layer_*`, `scua_windows`, `scua_screenshot`, `scua_focus`, `scua_inspect`, `scua_act`, `scua_wm_*`) | Drive real browsers, off-screen Agent Space layers, native macOS windows, and window layouts through Scout Computer. |

Use `--profile full` to register all local tool groups. To add only
the tools you need, pass one or more group names separated by commas. Every
group adds to the default; selecting two groups gives you their union.

| Group | Additional tools |
| --- | --- |
| `aliases` | `alias_list`, `alias_resolve`, `alias_set`, `alias_repoint`, `alias_unset` |
| `apps` | `artifact_view`, `scout_flight_tail`, `scout_artifact_preview`, `scout_flight_cancel` |
| `chat` | `chat_status`, `chat_catch_up`, `chat_ack`, `chat_post`, `chat_react` |
| `git` | `worktree_changes`, `diff_read` |
| `integrations` | `integration_setup`, `integration_get`, `integration_verify`, `integration_manifest`, `integration_start`, `integration_pause`, `integration_disconnect`, `integration_resume`, `vercel_board_plan`, `vercel_board_dispatcher` |
| `mailbox` | `session_attach`, `session_get`, `session_poll`, `session_ack` |
| `memory` | `memory_search`, `memory_get`, `memory_put`, `memory_supersede`, `memory_forget` |
| `operator` | `decision_read`, `post` |
| `routing` | `where`, `check`, `route_context` (also enables the Scout routing prompt) |
| `sessions` | `agent_start`, `card_create`, `session_inventory`, `session_search`, `session_names`, `session_rename`, `tail_events` |
| `terminals` | `herdr_workspaces`, `rex_start_agent`, `rex_status`, `session_send` |
| `tasks` | `board_read`, `task_claim`, `task_renew`, `task_release` (Scout's board; every generated plugin loads it) |
| `work` | `skill_list`, `skill_run`, `flight_cancel`, `label_brief`, `label_feed`, `label_cancel`, `work_update`, `work_retry`, `work_move`, `work_review`, `work_lifecycle`, `derived_read`, `derived_write`, `derived_pending` |

```sh
scout mcp --profile git,work
OPENSCOUT_MCP_PROFILE=sessions scout mcp serve
scout mcp install --host codex --profile full --force
```

`--profile computer`, on its own, serves only the computer-use `scua_*` tools
and none of the coordination tools. It is for hosts that bring their own
agents and threads, such as T3 Code (see `arach/t3-cua`).

The flag overrides `OPENSCOUT_MCP_PROFILE`; `--profile default` explicitly
selects the 54 default tools. Use `full` on its own. Unknown names and empty selections
are errors. The deprecated `invocations_ask` requires **both** `full` and
`OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK=1`; prefer `ask`.

A stdio install saves an explicit selection (flag or environment) in the
host entry. Codex stores it in the MCP server's environment so Scout-managed
sessions keep it when they supply their own launcher. Other hosts store it in
the launch arguments. Without a selection, Scout uses the environment passed
by the host. Use `--force` to replace an existing entry.

A shared install saves one profile for all clients. For example,
`scout mcp install --shared --profile git` enables the default tools plus the
two Git tools. Reinstalling without a selection keeps the shared profile. To
change it, run `scout mcp install --force` to switch hosts back to stdio,
let the old sessions exit and the shared server drain, then install the new
shared profile. A session cannot enlarge the server's tool list at call time.

The shared listener's `/stats` and `/sessions` are local diagnostics, not
anonymous health checks. Use `scout doctor --detail` to probe the listener.
Local diagnostic clients sign each GET with `sharedMcpDiagnosticsHeaders`
from `@openscout/runtime/extensions`, using the instance's support directory.
Restarting the listener invalidates outstanding proofs. MCP clients still use
`/mcp`; they do not need a diagnostics key.

On loopback TCP, the MCP event bridge must also sign each `/v1/mcp-events`
request. Its key is separate from the diagnostics and operator keys. The
supervisor supplies the detached bridge with a key-file path, not a secret in
its environment. The owner-only files protect against callers without access
to the instance's files, not against other code running as the same OS user.

The hosted gateway uses its own `mcp:core` catalog. Local flags and environment
settings do not change that contract.

## Local Claude Code events

Start a Scout broker with `OPENSCOUT_MCP_EVENTS=1` and its SQLite store. For
an interactive Claude Code session, set `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`
**before starting Claude**, not just in the MCP child. Scout-managed Claude
launches default to this setting when the broker flag is on; set the Claude
flag to `0` to opt out. Use either `scout mcp` or the shared loopback endpoint.
If Claude cached an older server, retry with `MCP_PROTOCOL_NEGOTIATION=auto`.

Ask Claude to subscribe to `flight.completed` and approve the prompt. See
[Claude Code's beta requirements](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server)
for supported accounts and modes. This is not a headless delivery path.
Keep `scout channel` for directed messages and older clients. A subscription
can start a turn with your current permissions; treat event data as untrusted.

On revision `2026-07-28`, `server/discover` advertises
`io.modelcontextprotocol/events`. Local `events/list` offers poll delivery
for `flight.completed`, `work.waiting` and `message.created`. Claude starts
with `events/poll` and a null cursor, then sends the returned cursor with
the same name and arguments. Scout also accepts an explicit local
`events/subscribe` with `delivery: { mode: "poll" }`; use its cursor for
polling or its ID as `subscriptionId` for `events/unsubscribe`. Readers
expire after five minutes without a poll. The broker checks the session,
agent and resource access. Polling does not require a public webhook or a
mesh bridge and does not replay records from before the subscription.

## Tool names

Tool names follow one canon, defined in `@openscout/protocol`
(`mcp-tool-naming.ts`) and enforced by `mcp-tool-naming.test.ts`:

- No model-facing tool starts with `scout_`.
- A one-word tool is a blessed bare verb that matches a `scout` CLI verb:
  `ask`, `reply`, `wait`, `show`, `query`, `announce`, `whoami`, `providers`,
  `where`, `check`, and `post`. The `lean` profile is the first five.
- Every other tool is `<domain>_<action>` with one singular domain noun:
  `agent_search`, `session_radar`, `flight_get`, `message_inbox`, `task_claim`.
- `scua_*` is the Computer Use namespace.
- App-only tools (`_meta.ui.visibility: ["app"]`, such as
  `scout_flight_tail`) are not model-facing. Built MCP App bundles call them
  by these wire names, so they keep them.

Older names still work. `tools/list` advertises only canonical names, and
`tools/call` resolves a legacy name in `SCOUT_MCP_TOOL_ALIASES`
(`scout_query`, `invocations_wait`, `agents_search`, `sessions_radar`,
`scout_board_read`, and the rest) to its canonical tool. An alias reaches a
tool only when the active profile includes that tool. The `scout channel`
server lists `reply` and `send` and still accepts `scout_reply` and
`scout_send`.

## First collaboration

1. Call `ask({projectPath, harness, body})` for fresh work. Use `to` for a known
   recipient, or `on` with the path on another mesh host. Do not invent agent names.
2. Keep the receipt's task, message and delivery handles. Acceptance is not
   completion. Reuse `requestId` after an uncertain result.
3. Follow the task with `flight_get` or `wait`. A wait timeout
   ends only the caller's wait; it does not cancel the task.
4. Add context with `ask({ref, body})` while the task is unfinished. Cancel
   explicitly with `cancel: true`; text never cancels.
5. After completion, failure or cancellation, `ask({continue: ref, body})`
   starts a successor with the previous outcome as context.

Use exactly one route: `to`, `operator`, `channel`, capability
(`projectPath`/runtime), `ref` or `continue`. Channels require `fyi: true`.
A deliberate FYI creates only a durable message, with no invocation, flight or
work item. Unknown fields are errors.

## Answering

`reply({ref, body})` sends the final answer and completes the task.
`progress: true` writes its work record without closing it; `failed: true`
closes it as failed. Only the current recipient may answer. The first final
wins, including races with an automatic harness final or cancellation.

A captured harness final is already an answer; do not call reply as well.
For explicit-completion tasks, wait for joined work and refresh
`current_reply_context` before the final. `reply({to: messageId, body})`
is a plain conversation reply without a task lifecycle.

External mailbox deliveries include a task ref and a correlated return address.
Copy that address into `reply`; it retains session ownership and token checks.
The runtime's existing external-session HTTP transport remains available.

## Operator tasks

- `ask({operator: true, body})` creates a human-owned task and requests a push.
- `options` offers choices. `permission` and `because` carry permission metadata.
- `defaultAction` lets work proceed. At the answer deadline (default 1800
  seconds; `window` overrides it), an unanswered task completes as
  `proceeded with default`. A late answer is marked late, not substituted
  for that outcome.
- `fyi: true` is news with no task. Add `notify: true` only for news worth
  interrupting. Default-action tasks request normal priority.
- Recording and notification status are separate. A requested push remains
  unconfirmed and depends on device permission, settings and transport.

## Waiting and other tools

Both CLI and MCP asks default to returning on acceptance. MCP retains an
explicit `replyMode: "inline"` wait. The legacy value `"notify"` means
acceptance and is unrelated to operator `notify`.

Use `whoami` when identity is unclear, `agent_search` and `agent_resolve`
for discovery, `broker_feed` for broker records, and the `sessions` group's `tail_events` for observed harness activity.
Transcripts are not Scout messages. The `work` group includes `work_update`
for work not tied to a task.

The protocol catalog in `packages/protocol/src/mcp-core-tools.ts` defines the
hosted core tool set. Removed sending tools have no deprecated definitions.
Old CLI sending verbs are reserved tombstones that print replacement commands
and never deliver. Runtime and web transport routes remain unchanged; uncertain
old dispatches reconcile under their original operation. Upgraded callers
require the target runtime's `ask-reply/1` capability before dispatch.

See [agent communication rules](agent/scout-comms.agent.md) and
[the accepted contract](plans/ask-and-reply.md).
