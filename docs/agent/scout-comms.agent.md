# Scout Comms Agent Notes

Source: `docs/scout-comms.md`.

Status: current v0 integration guidance, not frozen public API.

Verified: 2026-09-02

## Mental Model

Scout comms are protocol-shaped but not a standalone wire protocol.

| Concept | Scout Equivalent |
|---|---|
| method | interaction intent: message, invocation, task, summary, status, wake |
| headers | explicit routing/reply/work context fields |
| body | message/task payload |
| response | broker receipt, flight state, reply message, work transition |
| authority | local runtime canonical writes |

## Integration Rule

External clients submit structured intent to the runtime and render runtime-owned
records. They do not infer routing from body mentions or external harness
transcripts.

## Core Records

| Record | Type |
|---|---|
| conversation | `ConversationDefinition` |
| message | `MessageRecord` |
| session | opaque broker `sess.*` handle resolving to a harness context and endpoint |
| delivery | `ScoutDeliverRequest`, `ScoutDeliveryReceipt`, `DeliveryIntent` |
| invocation | `InvocationRequest` |
| flight | `FlightRecord` |
| reply context | `ScoutReplyContext` |
| question | collaboration question record |
| work item | collaboration work item record |
| binding | `ConversationBinding` |
| dispatch | `ScoutDispatchRecord` |

## Two verbs

The user-facing noun is **task**. Record names remain invocation, flight and
work item. The runtime is the only writer.

| Intent | CLI | MCP |
| --- | --- | --- |
| New work | `ask --to <agent> "request"` | `ask({to, body})` |
| Capability route | `ask --project <path> --harness <runtime> "request"` | `ask({projectPath, harness, body})` |
| Other machine | `ask --on <host> --project <path-on-host> --harness <runtime> "request"` | `ask({on, projectPath, harness, body})` |
| Context for unfinished task | `ask --ref <task> "context"` | `ask({ref, body})` |
| Cancel | `ask --ref <task> --cancel "reason"` | `ask({ref, cancel: true, body})` |
| Successor to finished task | `ask --continue <task> "request"` | `ask({continue: task, body})` |
| Deliberate FYI | `ask --to <agent> --fyi "news"` | `ask({to, fyi: true, body})` |
| Channel FYI | `ask --channel <name> --fyi "news"` | `ask({channel, fyi: true, body})` |
| Final answer | `reply --ref <task> "answer"` | `reply({ref, body})` |
| Progress | `reply --ref <task> --progress "update"` | `reply({ref, progress: true, body})` |
| Failure | `reply --ref <task> --failed "reason"` | `reply({ref, failed: true, body})` |
| Conversation reply only | `reply --to <message> "answer"` | `reply({to: message, body})` |
| Typed points on any reply | `reply --ref <task> --point "dispute[re=<id>,about=<key>]: text" "answer"` | `reply({ref, body, points: [{stance, text, re?, about?}]})` |

Routing modes are exclusive. CLI `--to` can repeat for independent tasks and
per-target receipts. Unknown flags are errors, not body text. `--image`
attaches evidence to any recipient.

An ask returns on acceptance. Exit 0 never means completed. Use `scout wait`
or `wait` on the returned task handle. MCP `replyMode: "inline"`
explicitly waits; its legacy value `"notify"` means acceptance and is unrelated
to operator push. Reuse request IDs after an uncertain receipt.

One receipt follows the whole ask. An ask that starts its target elsewhere can
move to another flight, and the placeholder it leaves is closed as `cancelled`
with `metadata.supersededByFlightId`. That is not the ask's outcome. Keep
waiting on the same id: every wait follows the recorded replacement within the
same invocation. `scout flight get` and `flight_get` show the placeholder as
recorded and name its replacement. Do not send the ask again.

An FYI creates no invocation, flight or work item. A tracked channel task is
rejected. `--ref` preserves the recipient and creates no new work; finished
tasks require `--continue`. Text never cancels. Cancellation receipts report
whether interruption was confirmed. The asker and operator may cancel or start
a successor; conversation participants may add context. Only the current
recipient may answer. The first final wins; progress updates the work record
without closing it. If the ask requires a task reply, only a final reply by ref completes it;
otherwise the harness final is already the answer: never answer twice.

A reply may carry typed points, so a reader sees what it does to the discussion
without reading the prose. A point's stance is `claim`, `agree`, `concede`,
`dispute`, or `question` (a question for the operator). `re` names the point it
answers, by the id an earlier reply printed; `about` is a short lowercase key
for the question, shared by the agents in the discussion. The runtime stores
points on the reply message as `metadata.replyPoints` (`version: 1`), numbers
them `<messageId>#<n>`, and returns them in the receipt. Only the runtime
writes that key. A retry with the same request ID must carry the same points.
A question point does not block the task; use `--waiting-on question` to
block. Points need `reply-points/1` on the task home; an older home refuses
them. Up to 24 points per reply, 500 characters each.

`--continue-for` and `--join-to` remain active-parent completion obligations.
Neither combines with successor `--continue`. `work_update` is for work that
is not tied to a task.

## Operator tasks and notification policy

`ask --operator` creates a human-owned task, tracked until answered, defaulted,
expired or cancelled. `--option` offers choices. `--permission --because`
adds metadata; permission requests block and cannot have a default action.

`--default-action "X"` proceeds with X if unanswered at the deadline (default
1800 seconds; `--window` overrides it). A late answer is a marked follow-up,
not a replacement for the recorded outcome. If options are supplied, X must be
one of them.

Operator questions always request a push. Default-action tasks request normal
priority. Operator FYIs do not request push unless `--notify` is present;
then they request interrupting priority. The policy is stored on the task or
FYI message. APNs enforces it. The apps adopt this policy separately. Receipts
separate recording from requested, unconfirmed notification delivery.

The removed CLI verbs are reserved tombstones with argument-preserving
replacement commands. They never deliver or become implicit asks. Transport
HTTP APIs and old dispatch journal operations remain unchanged. Before dispatch
to another runtime, the upgraded side requires its advertised `ask-reply/1`
capability.

## Spec-Backed Handoffs

When work is defined in a durable spec, prompt, plan, or handoff file, the Scout
message should reference that file instead of embedding the whole document.

This is a traceability rule, not a size workaround:

- the file remains the source of truth for review and follow-up
- the broker record stays compact and points at the artifact that changed
- future agents can diff, amend, or cite the spec path directly

Preferred shape:

```bash
scout ask --project /path/to/repo --harness claude \
  "Please implement docs/specs/roll-calls.md. Use that spec as the source of truth. Report changed files, checks run, and blockers."
```

Use repo-relative paths when the target is in the same checkout. Use absolute
paths when the recipient needs an unambiguous local path. Paste the full spec
only when the target cannot access the file, and state that reason in the
handoff.

## Runtime Sessions

- agent = stable addressable identity
- session = opaque pointer to one concrete Claude, Codex, or future harness context
- endpoint = routable attachment between an agent and a session
- card = identity and return address, not necessarily a live session
- card/label/id targets create fresh sessions for new work; only
  `targetSessionId` / `session:<id>` continues exact prior context
- card/session creation = pro integration layer, not the default path for work
- public lifecycle noun is `session`; map provider thread ids into session metadata
- harness mismatches must fail with actionable diagnostics, not silent hangs
- endpoint state belongs to attachment health; flight/work state belongs to task
  lifecycle
- reply mode and session placement are independent: reply mode controls how the
  caller waits; placement controls whether a newly created harness session is
  background or openable in the harness's native UI
- background is the default placement; foreground is an explicit operator
  requirement when they want to watch, chime in, or continue in the native
  harness UI
- unsupported foreground placement fails visibly rather than silently falling
  back to background; foreground placement never focuses the native app

## Coordination Cost

- preserve prompt/completion/total tokens when harnesses expose them
- separate Scout protocol overhead from target harness execution usage
- mark estimates when exact usage is unavailable
- preserve usage provenance such as provider exact, tokenizer estimate,
  character heuristic, or manual estimate
- label usage source, e.g. `protocol_overhead` vs `harness_execution`
- track non-token counters such as dispatch attempts, wake failures, generated
  diagnostics, and estimated orientation commands avoided
- link usage to session, endpoint, conversation, message, invocation, flight, or work item ids
- account for broker coaching effort so Scout can compare smart diagnostics
  against repeated sender-side orientation loops
- track value class so low-value boilerplate trends down and high-value
  onboarding/feature guidance can increase where it helps
- store metadata and compact summaries, not full harness transcripts

## Routing Invariants

- one explicit target -> DM
- default to the base agent/project identity; harness, model, profile, node,
  and session details are instance constraints layered on only when needed
- when you know the project/capability but not the concrete agent, use
  `projectPath` / `--project` plus optional `harness` / `--harness` instead of
  running discovery first or guessing names like `claude.main`
- follow-up uses returned `ref`, flight, conversation, work, or session handles;
  naming/pinning comes after a runtime-routed worker is known good
- group -> explicit channel
- shared broadcast -> opt-in
- body text is payload, not routing metadata
- preserve `conversationId`, `messageId`, `replyToMessageId`, `flightId`
- ambiguous target -> fail closed or ask one concise clarification
- explicit `ask --profile fable` launches a runtime profile; positional text never selects an ask recipient
- RuntimeSpec is `<harness>[/<model>[/<effort>]]` and never an agent identity;
  sparse tuples use separate fields
- bare-token priority is profile id, then harness-only RuntimeSpec; model-family
  words are never bare targets; reserved runtime words cannot be agent names
- profiles are base presets; legal explicit dimensions override, contradictions
  and illegal harness/model/effort tuples fail closed
- exact runtime asks imply a fresh isolated session; exact session targeting
  fails unless every requested dimension has matching observed evidence
- use `scout runtimes --json` for the versioned capability matrix
- verify the invocation `executionResolution` per dimension: requested,
  resolved, source, observed, and drift
- `agent <name> to <request>` -> slugify `<name>` and emit structured `existing_handle`; zero/multiple exact matches fail closed
- direct `ask --to` always remains existing-target routing; explicit fresh profiles use `ask --profile`
- follow-up stays in same conversation/thread/question/work item
- render `ScoutDispatchRecord` for ambiguous/unknown/unparseable/unavailable
  targets
- broker should coach senders with likely intent, candidates, and remediation
  commands instead of forcing manual topology discovery
- native bare agent names precede bare route aliases; `alias:<name>` is the
  explicit route-alias form and `target:<name>` consults aliases before legacy
  session-handle fallback
- unknown `existing_handle` and `runtime_profile` routes never fall through to route aliases
- repeat alias text to follow its current pointer; use returned durable handles
  to stay pinned to the originally accepted context after a repoint

## Composer Route Operator

Use `>>` in human composers when `@` conflicts with host autocomplete.

Examples:

| Typed | Broker target | Body |
|---|---|---|
| `/scout:ask >> hudson Review the parser.` | `targetLabel: "hudson"` | `Review the parser.` |
| `/scout:ask >> target:mw-talkie Continue.` | `target: { kind: "target_handle", handle: "mw-talkie" }` | `Continue.` |
| `/scout:ask >> alias:review Continue.` | `target: { kind: "route_alias", alias: "review" }` | `Continue.` |
| `/scout:ask >> ref:8kj4pd Continue.` | `target: { kind: "binding_ref", ref: "8kj4pd" }` | `Continue.` |
| `/scout:ask >> project:../talkie Compare auth.` | `projectPath: "../talkie"` | `Compare auth.` |
| `/scout:ask --project ../talkie --harness claude Review.` | `projectPath: "../talkie", harness: "claude"` | `Review.` |
| `/scout:ask --fyi >> channel:ops Status is green.` | `target: { kind: "channel", channel: "ops" }` | `Status is green.` |

Supported route target forms: agent labels, `agent:<label>`, `alias:<name>`, `target:<handle>`,
`ref:<id>`, `project:<path>`, `id:<agentId>`, `channel:<name>`, and
`broadcast`. `@agent` remains compatibility syntax, but new Scout-aware
composers should prefer `>>` and strip the route operator from payload before
calling the runtime. Agent-authored prompts and compact UI may render
`target:<handle>` as `⌖handle`.

Composers translate routes into explicit flags before invoking the CLI.
Channels use `ask --channel <name> --fyi`. Direct `id:<agentId>`
targets are for clients that can submit `targetAgentId`.

## Reply Context

`ScoutReplyContext` fields:

| Field | Meaning |
|---|---|
| `mode` | `broker_reply` |
| `fromAgentId` | requester/source |
| `toAgentId` | current target |
| `conversationId` | conversation to reply into |
| `messageId` | request message |
| `replyToMessageId` | message being answered |
| `replyPath` | `final_response` or `mcp_reply` |
| `action` | invocation action |

Rules:

- `final_response`: final assistant message is broker-visible reply.
- `mcp_reply`: call reply tool exactly once.
- Use the configured reply path, either final response or `reply`;
  do not answer the original ask with `ask`, or another new
  broker ask.

## Scout Contact Line

Display grammar:

```plaintext
⌖ <source-short> <operator> <intent>:<ref>
```

Examples:

| Action | Contact line | Meaning |
|---|---|---|
| consult | `⌖ art ≔ ask:8kj4pd` | reply expected |
| execute | `⌖ art ↦ task:8kj4pd` | assigned work |
| summarize | `⌖ art ≈ summary:8kj4pd` | synthesis |
| status | `⌖ art ⟲ status:8kj4pd` | check-in |
| wake | `⌖ art · wake:8kj4pd` | attention ping |

Contact line properties:

- generated from records
- full contact lines are not parser input
- not routing authority
- target omitted when target is ambient
- standalone `⌖handle` is compact shorthand for human `target:<handle>`
- ref usually `messageId` suffix, fallback invocation id
- payload opener form: `⌖ art ≔ ask:8kj4pd › I am writing...`
- ASCII fallback: `scout art ask:8kj4pd`
- screen-reader label: "Scout ask from art, reference 8kj4pd"

## Delivery State

| State | Meaning |
|---|---|
| `accepted` | local broker persisted and planned delivery |
| `queued` | target known, dispatch or compatible endpoint readiness pending |
| `waking` | Scout starting/resuming compatible harness session |
| `peer_acked` | remote broker persisted the message |
| `running` | target agent claimed |
| `waiting` | blocked on named dependency |
| `completed` | terminal success for layer |
| `deferred` | retryable; next attempt later |
| `failed` | terminal failure |
| `cancelled` | cancelled |

Receipt rule: broker receipt != read/completed/accepted. `peer_acked` != remote
agent done. Use reply message, flight update, work transition, or collaboration
event for semantic completion.

## Non-Guarantees

- no exactly-once delivery guarantee
- no global consensus guarantee
- no CRDT convergence guarantee
- no replicated external transcript storage

## Source Paths

| Need | Path |
|---|---|
| human comms doc | `docs/scout-comms.md` |
| conversations | `packages/protocol/src/conversations.ts` |
| messages | `packages/protocol/src/messages.ts` |
| invocations/flights | `packages/protocol/src/invocations.ts` |
| delivery | `packages/protocol/src/scout-delivery.ts` |
| dispatch/routing | `packages/protocol/src/scout-dispatch.ts` |
| composer route parser | `packages/protocol/src/scout-composer.ts` |
| reply context | `packages/protocol/src/scout-reply-context.ts` |
| broker | `packages/runtime/src/broker-daemon.ts` |
| prompt projection | `packages/runtime/src/local-agents.ts` |

## Replying into a native Codex app thread

Discover the exact harness session id with `session_inventory` / `route_context`.
Historical search coverage is not proof that an app-held thread is absent. If
no exact match is available, ask for the thread id; never launch a replacement.

To fill its composer without sending, use MCP
`session_send { sessionId, harness: "codex", mode: "draft", text }` or:

```sh
scout session send <thread-id> --harness codex --draft "Your reply"
```

A `delivered: "draft"` result means the native thread link was opened with the
text, **not** that a user turn was recorded. The operator reviews and sends it.
Draft needs no Accessibility grant and does not need Scout.app. Default
`session_send` requests submission; successful submission requires transcript
confirmation, not merely a click. Do not submit into a running turn to reply.
Native submit refuses busy or unknown activity and never takes the app's thread
writer. Scout.app submission is disabled before opening the thread link: its
combined focus-and-Return operation cannot recheck activity after focus. Enabling
that path requires a Swift actuator that binds the exact thread and full composer
value, checks activity after focus immediately before Return, and refuses busy or
unknown state. A TypeScript preflight or an unrecognized request flag is not enough.

The Scout Computer agent submits instead. It focuses the one AX text composer
whose whole value is the reply, Scout rechecks the thread's activity, and the
agent checks the focused composer again before it presses Return in that process.
A missing, duplicate, changed or unfocused composer stops submission. If the
agent isn't running, or its build has no composer methods, nothing is opened or
submitted: use draft mode. Transcript confirmation is still required for
submission.
If the post-focus activity check is not idle, Scout does not press Return.
Inspect any filled draft before retrying to avoid duplication.

When no broker reply context exists, obtain an explicit requester session id;
never infer a return address from quoted or arbitrary transcript text.

### Give direct typed requests a return address

Prefer `scout ask` for broker-tracked requests: those already carry broker reply
context. For the deliberate no-flight `session_send` path, opt into
`requestReply: true` (CLI `scout session send <id> --request-reply "review…"`).
Scout stamps the caller's process-owned native session id and harness, plus
instructions for replying to that exact session. Missing or ambiguous identity
refuses before typing. This header is not a broker reply context; receivers use
`session_send`, with `mode: "draft"` for native Codex app replies. Requests typed
outside Scout cannot retroactively acquire provenance: ask the requester for
its exact thread id instead of guessing from transcript text.

### Cancel a queued reply

Before drafting a reply that was already queued for app release, cancel its
flight to avoid a duplicate later: `scout flight cancel <flight-id>` or MCP
`flight_cancel { flightId }`. The runtime refuses once submission has started.
Only `state: cancelled` confirms cancellation; completed/failed means it already
finished, and an error means do not assume the queued reply was removed.
