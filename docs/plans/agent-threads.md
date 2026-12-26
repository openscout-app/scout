# Threads for a persistent agent

Status: Core thread routing, keyed Claude forks, parent receipts and
`scout agent threading` have shipped. App views are separate.

## Outcome

An operator talks to one persistent agent and gives it several unrelated
errands in a row: "rebase the open PRs", "find what the wiki says about
project X", "start a change from this document and ask me questions". Each
errand gets its own thread. Each thread runs in its own harness session,
forked from the agent's session at the moment the errand was posted, so it
starts with what the agent already knows and does not mix with the other
errands. Replies in a thread continue that thread's session. The agent's
main lane gets a one-line receipt when a thread finishes or gets blocked.

The person decides where a message goes, as in Slack: a top-level message
starts a thread and a reply continues one. Scout does not infer topics.

## Terms

- **Parent session.** The agent's current harness session. It stays thin:
  it listens and hands off. Work happens in forks.
- **Thread.** A `thread` conversation whose `parentConversationId` is the DM
  with the agent. Its metadata pins the agent, the parent session and the
  fork key.
- **Fork.** A harness session made from the parent session for one thread.
  For Claude it is `claude --resume <parent> --fork-session --session-id
  <fork>`. One fork per thread; later replies in the thread resume that fork.

A thread is a child session of the same base agent, not a new agent identity.

## Setting

`threading` decides how top-level messages to an agent are handled.

| Value | Behavior |
| --- | --- |
| `off` (default) | One continuous session. Every message goes to it. This is today's behavior. |
| `fork` | Each top-level message opens a thread and a fork of the parent session. |

Precedence: conversation, then agent, then `off`.

- Conversation level: `metadata.threading` on the DM's `ConversationDefinition`.
  Set it with `POST /v1/conversations/:id/threading`, or
  `scout agent threading <agent> fork --dm`.
- Agent level: `threading` on the agent's registry entry, published as
  `metadata.threading` on the agent record. A registry entry is the source
  of truth because local agent sync rebuilds agent records from it. Set it
  with `scout agent threading <agent> fork`.

`GET /v1/agents/:id/threading` returns both values and the one in effect.
`POST` takes `{threading, scope: "agent" | "dm", dryRun}`; `null` clears a
value. Both accept an agent id or handle.

A change applies to new messages only. Turning `fork` on forks from the
parent session as it is now. Turning it off sends new top-level messages to
the parent again; open threads keep their forks.

## Delivery

1. A top-level message from the operator to an agent this runtime knows
   arrives (target is the agent, no channel, no reply ref, no explicit
   session, harness or other execution choice). A DM that another node owns
   is threaded by that node, not here.
2. The runtime resolves `threading` for that DM. With `off`, nothing changes.
3. With `fork`, the runtime finds the parent session: the agent's Claude
   endpoint on this node, preferring harness-verified tmux evidence, then one
   consistent session alias. Pending, adopted or conflicting bindings are
   skipped. With no such session, or another
   harness, the message goes to the agent as today, and
   `metadata.agentThreadSkipped` on the message says why it did not fork.
4. The runtime routes the message to the parent session with a fork key
   equal to the thread id. Planning reads only. Once routing has accepted
   the fork, the runtime creates the DM if needed and the thread
   conversation, and posts the message there. A refused route writes nothing.
   The thread id derives from the request id, so a retried request reopens
   the same thread. The DM gets no attention pointer for the thread.
5. Session wake with a fork key always forks. The fork's session id derives
   from the parent session and the key, so two first messages in one thread
   register one fork. A thread whose fork exists continues it without
   reading the parent transcript. A keyed fork never falls back to the
   parent session: if no fork can be made (no transcript here, another node
   holds the session), the delivery is refused with
   `session_fork_unavailable`.
6. A message posted to a thread conversation, to that agent, is routed with
   the thread's pinned parent session and fork key, so it continues the fork.

## Receipts to the parent

When a thread's flight completes, fails, is cancelled or waits on the
operator, the runtime posts one quiet status line to the DM: the thread
title, its state and the first line of the flight summary or error. It sets
`threadConversationId` and `metadata.agentThread` to name the thread, and
`audience.delivery: "none"`, so the record exists and nothing wakes. The
message id derives from the flight and state, so a finish posts once; each
wait on the operator posts its own receipt. A receipt lost to a crash
between the state change and the post is not replayed.
Questions for the operator still go to the inbox.

## Topology

`WorkTopologyKind` gains `threads`. Members carry `threadParentConversationId`.
When every member names the same parent conversation, the kind is `threads`
and `isSwarm` is false. Thread invocations carry `threadParentConversationId`
and `agentThreadId` in their metadata; the apps fill the member field from
there. This check runs before the swarm rule. A thread that
fans out into its own workers is still a swarm inside that thread.

## Slices

1. Protocol: the `threading` type, its resolver, the `threads` topology kind,
   and the `forkKey` field on a session target.
2. Runtime: the conversation `threading` route and durable update; agent
   `threading` from the registry entry.
3. Runtime: keyed forks in session wake.
4. Runtime: the delivery hook for top-level messages and thread replies.
5. Runtime: receipts to the parent.
6. CLI: `scout agent threading`, to read and set `threading`, with
   `--dry-run`. No MCP tool yet: an agent can run the CLI, and the tool
   surface stays small until a harness needs one.
7. Apps (separate change in the apps repository): the thread list and thread
   view in the agent DM, and the toggle.

## Not in scope

- Codex forks. Scout's Codex transport cannot fork a thread yet. A Codex
  agent with `fork` keeps one session, and the message says so.
- Forking from an older message. Forks start from the parent's current tip.
  Keeping the parent thin makes the tip the right point.
- Moving a message between threads.

## Open questions

- A fork today registers a session actor beside the base agent. Threads
  should present as the base agent. Decide whether the fork actor carries
  the base agent id or only a link to it.
- Which app views group these flights as a swarm today. The topology kind
  covers work detail; session board grouping may need its own check.
