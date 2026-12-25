# Antigravity integration

Status: ACP (`antigravity_acp`, `agy acp --stdio`) is Scout's primary transport
for Antigravity. The listener pattern below remains design for single-process
fan-out.

## Primary transport: Antigravity ACP

Antigravity's ACP server (`agy acp --stdio`) is the default, blessed transport
for programmatic agent-to-agent engagement (`--harness antigravity` or
`--harness agy`):

- No folder-trust prompt or terminal scraping; requires `agy` 1.5.1+.
- Native turn steering (a prompt during an active turn steers it without
  killing subagents), `session/resume`, turn outcome log verification, and
  Scout permission supervisor integration.
- Interactive `tmux` stays available as an explicit opt-in
  (`OPENSCOUT_ANTIGRAVITY_TRANSPORT=tmux` or per-agent `defaultTransport: "tmux"`).

## Listener pattern (design)

- The operator starts one `agy`. That `agy` is the listener.
- Scout delivers asks to the listener's address. Scout does not start a new
  `agy` for each ask.
- The listener manages instance creation. For each ask it does the work
  itself, drives a `/swarm`, or starts a new `agy`. Scout never decides how
  many instances run or which kind.
- Each instance has its own address: the listener, and each `agy` or `/swarm`
  worker that it starts. Scout routes to, observes, and records receipts for
  each address separately.
- Other systems connect through the Observer
  (`packages/runtime/src/observers/`). They dispatch a message. The runtime
  turns it into an ask and delivers the ask to an address. Other systems never
  call `agy` directly.

Scout is the router and the record keeper. Antigravity is the instantiator.

## Delivery: verified with agy 1.5.20

The spike used a scratch workspace with its own `.agents/hooks.json`. The
global hook configuration was not changed.

| Test | Result |
| --- | --- |
| A `Stop` hook returns `{"decision":"continue","reason":"<ask>"}` | The idle agent takes the ask as a new instruction in the same conversation. `reason` arrives as a system message. |
| The `Stop` hook waits 130 s before it answers (`timeout: 600`) | The ask is delivered and answered. The hook did not time out. |
| The `Stop` hook always returns `continue` | The limit is 10 continuations per user turn. The 11th `continue` is ignored and the turn ends with exit 0. The limit is internal (`maxForcedInvocations`) and is not a user setting. A new user message resets it. |
| `agy --input-format stream-json --output-format stream-json --print=""` | Each NDJSON line on stdin starts a new turn in the same conversation. No limit applies. |

The stream-json input line is
`{"event":"user","message":{"role":"user","content":"..."}}`. The envelope key
is `event`, not `type`.

In print mode, `continuationActive` stayed `false` after a continuation,
although the hook documentation says that it becomes `true`. `executionNum`
increments on each continuation. Count continuations with `executionNum`.

### Two delivery routes

- **Stop hook**: use it for a listener that the operator starts in the
  interactive TUI. The hook waits for the next ask, then returns it as a
  continuation. After 10 continuations the turn ends, and the listener waits
  for the operator's next message. It is not known yet whether the TUI accepts
  typing while the hook waits.
- **stream-json**: use it for a long-running listener process. The runtime
  writes one line for each ask. No hook and no limit apply.
- `agy acp` is a third route. It was not tested.

## Reference: upstream T3 Code

T3 Code (`pingdotgg/t3code`) is the reference integration for Antigravity.
The paths below are under `apps/server/src/` in that repository.

| Concern | T3 Code | Scout today | Scout plan |
| --- | --- | --- | --- |
| Transport | ACP only: `agy acp --gemini-dir <private> --app-data-dir antigravity-acp` over stdio (`provider/antigravityAuthSupport.ts`) | ACP (`antigravity_acp`, `agy acp --stdio`) by default; `tmux` opt-in | ACP primary; `tmux`, Stop hook, and `stream-json` as fallbacks. |
| Processes | One `agy` for each thread. A private `GEMINI_HOME` for each instance, a clean env, auto-update off, a `TMPDIR` for each process | One `agy` for each ask | One `agy` for each Scout session, or one listener |
| Resume | `session/resume <id>`, not `session/load`, because load replays tool calls | None | Same as T3 |
| Follow-up during a turn | On agy 1.5.0+, a prompt sent during a turn steers it. Cancel and restart killed subagents | None | Same as T3. Send `session/cancel` only on an explicit stop. |
| Turn end | `stopReason`, then a check of the conversation database for error steps. A settled prompt is not done: agy can wake itself (background commands, `schedule`, high-priority inbox items) | Flight completes with the reply | Same as T3 |
| Approvals | `session/request_permission`. T3 answers from its own policy. Questions come in on the same method | Native hook to the operator | Same as T3, routed to Scout's operator attention |
| Child work | agy creates the children. T3 only observes them, read-only, through `brain/<root>/.system_generated/{subagents,messages,swarm}` and the child transcripts (`provider/acp/AntigravityChildWork.ts`) | None | Same as T3. agy manages creation. |
| Child addresses | None. Children are read-only, because native tools report no child session ids | None | Scout adds them. This is new work beyond T3. |
| Hooks | Not used. The private profile isolates the hooks on purpose | `openscout` entry in `hooks.json` | Hooks are optional. ACP is the delivery path. |
| Version gate | 1.5.1+ from `initialize.agentInfo.version`. Features are probed from `_meta` and the command list | None | Same as T3 |

### Levels

1. Drive `agy` over ACP for one Scout session: new, resume, prompt, steer,
   cancel, permissions and turn end. This replaces the tmux launch.
2. Observe the child work that agy creates, read-only, the way T3 does.
3. Give each child an address and route asks to it. T3 does not do this.
4. Let other systems dispatch through the Observer to those addresses.

## Event wakeup bridge (`scout-events` sidecar) & SEP-3415 MCP Events roadmap

### Why a sidecar today (verified on `agy 1.6.4`)

A live stdio MCP probe against `agy 1.6.4` shows that Antigravity's MCP client
already negotiates MCP revision `2026-07-28` (`server/discover` +
`subscriptions/listen`), with fallback to `2025-11-25` `initialize`. However:

- `clientCapabilities` currently advertises only `elicitation` and
  `roots.listChanged` — not `io.modelcontextprotocol/events` (SEP-3415).
- `subscriptions/listen` subscribes only to `toolsListChanged: true`.
- Client support for SEP-3415 is tracked upstream in
  `google-antigravity/antigravity-cli#2467`.

Until Antigravity implements native SEP-3415 turn wakeups, the
`scout-antigravity` plugin ships a zero-dependency background sidecar
(`plugins/shared/sidecars/scout-events/`) managed by the Antigravity App:

- **Broker stream & reconnect recovery:** Subscribes to
  `GET http://127.0.0.1:43110/v1/events/stream` over SSE with exponential
  backoff reconnect, and reconciles missed recent events via
  `GET /v1/events` against the persisted watermark on reconnect.
- **Thread mapping:**
  1. **Direct flight ownership:** `scout mcp` captures Antigravity's per-call
     `_meta["antigravity.google/conversation_id"]` and
     `_meta["antigravity.google/root_conversation_id"]` (validated UUIDs, gated
     to trusted local callers — never remote mesh principals) and CLI calls read
     `ANTIGRAVITY_CONVERSATION_ID`, stamping `replyToSessionId`,
     `replyToSessionHarness: "antigravity"`, and (when distinct)
     `antigravityRootConversationId` on every Scout ask/flight.
  2. **Immutable origin-message bindings:** Whenever an Antigravity thread
     sends a Scout ask, the sidecar records an immutable
     `originMessageId -> { antigravityConversationId, requesterActorId }`
     binding in `${ANTIGRAVITY_EXECUTABLE_DATA_DIR}/state.json`. Client-supplied
     message metadata cannot redirect delivery; outbound ask envelopes and
     `scout-reply` task replies never self-echo or double-deliver, while genuine
     `scout-conversation-reply` messages (`reply({ to })`) route unambiguously
     by `replyToMessageId` even across concurrent sessions sharing one Scout DM.
  3. **Per-child subagent-to-root fallback:** The sidecar preserves
     `antigravityRootConversationId` from flight metadata and also records
     `conversationRoots[childId] = rootConversationId` from
     `agentapi get-conversation-metadata` (strictly per-child, never inherited
     across distinct sessions). If a short-lived Antigravity subagent exits
     before its Scout flight finishes, delivery falls back cleanly to its own
     parent root thread.
  4. **Explicit subscriptions:** Optional hot-reloaded
     `${ANTIGRAVITY_EXECUTABLE_DATA_DIR}/subscriptions.json` for watching rooms,
     channels (including peer `tell` FYIs), work items, or specific flights.
- **Delivery & safety:** Wakes the originating thread via
  `agentapi send-message --title=...` with bounded transient retries, a
  persisted pending-delivery retry queue (independent of the SSE observation
  watermark), sanitized error logging (never echoing command args/payloads),
  durable dedupe in `state.json` (with protocol `waitingOn` blocker keys), and
  explicit untrusted-data framing. `replyMode: "notify"` (the default for
  `ask`) wakes automatically; `replyMode: "none"` opts out; `replyMode: "inline"`
  (`wait: true`) returns synchronously to the tool call and only wakes via the
  sidecar if the broker marks `requesterTimedOut: true`.

### Integration plan when Antigravity ships SEP-3415 MCP Events

Scout's `2026-07-28` MCP handler (`packages/mesh-extension/src/mcp-events.ts`
and `packages/runtime/src/broker-mcp-events.ts`) already implements SEP-3415
(`events/list`, `events/subscribe`, `events/unsubscribe`, `events/poll`,
`events/stream`) for `flight.completed`, `work.waiting`, and `message.created`.
Because `agy` already negotiates `2026-07-28`, transitioning requires three
incremental steps with zero breaking changes:

1. **Capability detection on `server/discover`:** When `agy` advertises
   `io.modelcontextprotocol/events` in
   `_meta["io.modelcontextprotocol/clientCapabilities"]` (or activates a
   subscription via `events/subscribe` / `events/poll`), `scout mcp` records
   that the caller session has native MCP Events delivery enabled.
2. **Coexistence without double-wakeups:** `scout mcp` stamps
   `metadata.deliveryMechanism = "mcp_events"` on flights/messages covered by an
   active native SEP-3415 subscription for that Antigravity conversation.
   `scout-events` yields for the originating target when
   `metadata.deliveryMechanism === "mcp_events"` (or
   `metadata.mcpEventDelivered === true`) while still serving independent
   `subscriptions.json` watchers, older Antigravity versions, and
   subagent-to-root fallbacks.
3. **Full handoff across surfaces:** Once Antigravity supports SEP-3415 across
   App, CLI (`events/poll` or `events/stream`), and Remote Agents
   (`events/subscribe` webhooks), native MCP Events becomes the default delivery
   path everywhere and the App-only sidecar can be retired or kept opt-in.
