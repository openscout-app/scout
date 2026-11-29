# Antigravity listener

Status: design, with a verified delivery spike. Nothing in this document is
built yet beyond the host integration entry.

## Pattern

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

## Parity with T3

T3 Orchestrator (`docs/t3-orchestrator.md`, `packages/runtime/src/t3/`) is the
reference for an orchestrator host that owns its own workers.

| Concern | T3 | Antigravity listener |
| --- | --- | --- |
| Who creates workers | T3 owns its cards, threads, workers and policies | The listener owns its `/swarm` workers and new `agy` instances. Same rule. |
| Address | `scout integration t3 attach` gives a thread a Scout session; asks use `--to session:<id>` | `session_attach_current` binds the conversation. Same delivery path. |
| Harness value | `--harness t3` is not valid. T3 is an orchestrator, not a harness | The current entry has role `execution_harness` for the tmux launch path. The listener adds the `orchestrator` role. Do not route listener work by `--harness`. |
| Record before delivery | The broker persists the Scout message ID before it submits to T3 | Persist the ask before the hook or stdin hands it over. |
| No replay | The card run is sent once. Reconciliation never relaunches | Hand each ask over once. If the hook dies, mark the delivery unconfirmed. Do not hand it over again. |
| Turn correlation | `resolveT3TurnResult` matches the reply to the exact Scout message ID | The next `Stop` event after a delivery ends that ask's turn. Correlate by `conversationId` and `executionNum`, and read the reply from the transcript. |
| Bounded observation | Card observation has a 30-minute window | Hook waits are bounded by the hook `timeout`. An expired wait returns `{}` and the ask stays queued. |
| Worker visibility | Board refresh projects cards into Scout work items | Workers that the listener starts register their own addresses through the hook (`conversationId`). Scout observes them. It does not create them. |
| Cancellation | Stays in T3's native UI. Scout stops tracking | Same: Scout stops tracking. The listener decides what to stop. |

### Gaps against T3

1. There is no runtime adapter. T3 has `BrokerT3Service.dispatch`. Antigravity
   needs a `dispatch` that queues the ask for a listener address and hands it
   to the waiting hook or the stdin stream.
2. The `orchestrator` role is missing from the host integration entry.
3. Instances that the listener starts have no registration step yet.
4. T3 projects work items with `externalContext`. A `/swarm` board has no
   projection yet.
