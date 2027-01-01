# Claude Code Current Implementation Protocol Notes

This reference captures the protocol assumptions encoded by the current
[adapter.ts](../adapter.ts) adapter.

## Process Model

The adapter keeps one `claude` process across ordinary turns. It launches
with `--print`, `--verbose`, `--input-format stream-json`,
`--output-format stream-json` and `--include-partial-messages`.

### Interrupting a turn

For a prompt already sent, the adapter sends a `control_request` with
subtype `interrupt`. A matching `control_response` acknowledges or rejects
the request. Acknowledgement alone does not end the turn. The adapter waits
for the turn to finish, with a timeout. A genuine failure still surfaces.

A late `result` can arrive without a turn identifier. Once the interrupted
turn ends, the next prompt waits while the adapter retires the old process.
Only the replacement process can answer that prompt. It uses `--resume`
with the same Claude conversation ID. A fork resumes its own ID without
forking again.

If the conversation was never saved or its ID is unknown, the adapter
fails each waiting prompt before sending it. If the replacement reports a
missing or different conversation, the adapter rejects that response and
holds back the remaining prompts. A prompt stopped while it is still
waiting for the replacement never reaches Claude. If the new process has
already received a prompt, check for side effects before resending it.

## Ownership Boundary

Claude Code owns its own filesystem ecosystem. The adapter may inspect
Claude-owned state to understand what Claude is doing, but it must not create,
edit, or delete Claude-owned files or settings.

Read-only inspection may include Claude session JSONL, discovered project
metadata, native `Agent` tool calls, and Claude team/task/subagent topology.
Prohibited adapter writes include `.claude` project files, subagent definitions,
team config, task lists, and MCP settings.

Explicit setup commands outside the adapter may register Scout with a Claude
host when the operator asks for that installation. That is a user-directed setup
operation, not adapter runtime behavior.

## Outbound Messages

The adapter writes newline-delimited JSON to stdin. A `user` message
carries these fields.

- `session_id`
- `message.role = "user"`
- `message.content`
- `parent_tool_use_id = null`

Answers to `AskUserQuestion` use `tool_result` content inside a `user`
message. Interrupts use `control_request`.

## Inbound Event Types

The adapter routes the following events.

- `system`
- `control_response`
- `stream_event`
- `assistant`
- `user`
- `tool_use`
- `tool_result`
- `result`
- `error`

## Normalized Behavior

- `assistant` text becomes completed `text` blocks.
- `assistant` thinking/reasoning becomes completed `reasoning` blocks.
- `stream_event` text and thinking deltas update streaming `text` and
  `reasoning` blocks.
- `tool_use` becomes `action` blocks, except `AskUserQuestion`, which becomes a
  `question` block.
- `tool_result` updates the correlated action block output and status.
- `result` ends the active turn.
- `error` emits an error block and fails the turn.
- Claude agent-team topology, when matched to the current session or cwd, is
  attached to `session.providerMeta.observedTopology` using
  `ObservedHarnessTopology`.

## Important Limitations

- File references are appended to prompt text rather than sent through a native
  file attachment protocol.
- There is no normalized approval decision channel.
- Claude-owned topology is observed only. The adapter does not author Claude
  subagents, teams, task files, or MCP configuration.
