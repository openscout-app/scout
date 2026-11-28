# Roll calls across machines

Status: proposal. Nothing in this spec is implemented. "Current behavior"
describes `main` as of 2026-11-28 (66e69714) and scout-platform `main`
(15966e84a).

A roll call asks every agent on another machine, or a named set of them, to
answer a question or to do something, and gathers their answers in one place.
The sender sees who answered, what each one said, and when the roll call is
done.

There are two kinds:

- **Ask.** "What are you working on?" or "Did you know the task labels moved
  to one table, and does your work line up with it?"
- **Act.** "Update `@openscout/runtime` to 0.6.2 so I can ship the Desk
  release." An act roll call is done only when each agent shows the change
  was made, not when it says it will.

Roll calls are for any team running many agents, not only for building Scout
with Scout. Making sure every agent in an org is on one dependency version is
the same problem as making sure every Scout agent knows about a naming change.

The spec has two versions:

- **V1: a blast.** The sender sends one roll call to a machine. That machine
  delivers it to its current agents, and each agent answers at one collection
  point.
- **V2: targeting and dispatch.** The sender names who should answer, by label
  or selector. The router on the receiving machine works out which agents that
  means, and dispatches, alerts, starts or forks sessions until each one has
  answered.

## Why this is needed

On 2026-11-28 the operator asked for a roll call from air to Arts Mini, to
check that work on Arts Mini lined up with that day's changes: the shared
task label table (scout-platform #2351, #2354), lifecycle hooks
(openscout-app/scout#347) and the registry fixes on `fix/desk-inventory`. It failed
in four separate places:

1. **The sender counted as unverified.** Arts Mini's agents refused both
   asks. The first came through MCP and was attributed to `local-unverified`.
   The second came through the CLI under a registered agent id, and was still
   attributed `source: unverified`. Each agent declined to describe
   unpublished work to a sender it could not verify.
2. **The busy agents had no address.** `scout who --machine arts-mini` listed
   34 agents in the scout and scout-platform folders, all idle or offline. The
   agents actually working on Arts Mini were not registered with Scout, so no
   ask could reach them.
3. **An ask to a project started a new session.** Each ask started a fresh
   session in the project folder. That session knew nothing about what the
   working agents were doing, so the best it could do was audit git.
4. **The answers were visible only to the sender.** Each roll call was
   recorded on air's broker (`taskHomeNodeId: air-local`). The refusals came
   back to air. A post to the `roll-call` channel stayed on air's broker,
   which no agent on Arts Mini reads. On Arts Mini, the operator saw only the
   incoming message.

## Current behavior

**Roll calls** (scout-platform `packages/web/shared/roll-call.ts`, added in
#2331)

- A roll call is a work item labelled `roll-call`. Its jobs are child work
  items (asks sent with `workItem.parentId`) plus work adopted by id in
  `metadata.rollCall.workIds`.
- A job is finished when it is done or cancelled. The roll call is complete
  when every job is finished.
- Answers are read from the lines in the roll call thread's messages, one per
  branch: acked, flagged, stopped or waiting. The work page shows them as a
  sheet above the job list (`RollCallSheet`).
- A routine checks every 30 seconds and sends the operator one notification
  when every job is finished.
- All of this happens on the machine where the roll call was created.

**Cross-machine asks**

- `scout ask --on <host> --project <path>` (MCP: `ask` with `on` and
  `projectPath`) starts a fresh session on that machine and forwards the
  brief. The task stays home on the sending machine.
- Mesh peers sign requests (`mesh-peer-auth.ts`), and each enrolled peer has a
  tier, `observe` or `control`.
- The receiving broker attributes every request on a `/v1/mesh/` path as
  `source: "unverified"` (`unverifiedPeer` in `broker-http-router.ts`), even
  when the peer's signature checks out. The four attribution sources are
  `local-admin`, `scoped`, `system` and `unverified`
  (`broker-attribution.ts`).

**Reaching an agent**

An agent receives a message only if Scout can put it into that agent's
conversation:

| How the session is connected | How a message arrives |
|---|---|
| Scout started it | The message is its next prompt. |
| Attached (`session_attach_current`) | Delivered as a new turn when the current turn ends. |
| Claude Code with the Scout channel plugin | Arrives as a `<channel source="scout">` block. |
| Not connected | Never arrives. The agent sees messages only if it calls an inbox tool, and only if told to. |

There is no way to address "every agent working in this folder" or "every
agent that depends on this package". A sender must know each session.

## Goals

1. A sender can send one roll call to another machine and have every current
   agent on that machine receive it, including agents Scout did not start.
2. Every answer reaches one collection point that both machines can read. The
   sender and the operator on either machine see the same tally.
3. A roll call from a trusted machine is accepted without each agent deciding
   on its own whether to trust it.
4. An act roll call is done only with evidence of the change.
5. An agent that is busy can answer without dropping its current work.
6. Sending a roll call twice, or delivering it twice to one agent, produces one
   answer per agent.
7. (V2) The sender can name who should answer, and the receiving machine works
   out who that is.

## Exclusions

- **Automatic action.** A roll call never makes an agent run a change without
  that agent's turn. The agent decides how and when to act.
- **Org-wide fan-out across many machines.** V1 and V2 address one receiving
  machine per roll call. A sender who wants several machines sends one roll
  call to each. A combined view across them is an open question.
- **Agents outside the mesh.** Cloud agents and Vercel Board are left out.
  Vercel Board can already collect answers, and stays a separate source.
- **Replacing asks.** An ordinary ask to one agent stays as it is.
- **Granting mesh trust.** Enrolling a peer stays `scout mesh enroll`. This
  spec adds one narrow permission on top of an existing peer, and does not
  create peers.

## Terms

- **Sender**: the machine and actor that create a roll call.
- **Receiving machine**: the machine the roll call is sent to.
- **Router**: the receiving machine's broker, acting on a roll call. It picks
  the agents, delivers to them, and tracks who has answered.
- **Recipient**: one agent session the router delivers the roll call to.
- **Answer**: one recipient's response, written to the collection point.
- **Collection point**: the one place where answers for a roll call are
  stored and read.

## Design

### Trust: a roll-call grant between two machines

Roll calls need a decision made once by the operator, not by each agent. The
grant is per direction, per machine pair, and per kind:

```text
air -> arts-mini: ask
air -> arts-mini: act
```

- The operator grants it on the receiving machine, with
  `scout mesh roll-call allow <peer> --kind ask|act`. `scout mesh roll-call
  revoke` removes it.
- The receiving machine must already list the sender as an enrolled peer. The
  grant does not create a peer and does not change its tier.
- `act` requires `ask`. Granting `act` does not grant anything beyond roll
  calls.
- The router must check the peer's request signature and the grant before it
  accepts a roll call. It must refuse a roll call from a peer without the grant
  for that kind.
- An accepted roll call carries attribution with `source: "peer"` and the
  peer's key id. This is a new attribution source. It means "a verified
  peer, acting under a grant", which is different from `unverified`.
- Recipients are told the roll call is verified, and under which grant. An
  agent can still decline a specific request, for example one that asks for
  file contents. Declining is an answer, not a silent drop.

The grant fixes problem 1, and only for roll calls. Every other request on a
`/v1/mesh/` path stays `unverified`, as today.

### The roll call record

A roll call has one record, kept on the receiving machine, because the
receiving machine knows its own agents.

```ts
type RollCall = {
  id: string;                    // rc-<ulid>
  requestId: string;             // the sender's idempotency key
  kind: "ask" | "act";
  from: { nodeId: string; actorId: string; keyId: string };
  title: string;                 // one line, shown in every list
  body: string;                  // the brief
  audience: RollCallAudience;    // V1: { scope: "current" }
  evidence?: RollCallEvidence;   // act only: what proves it was done
  deadline: number;              // epoch ms; the roll call closes after it
  createdAt: number;
  state: "open" | "closed";
};
```

- The sender's broker keeps a mirror of the record and its answers, updated as
  answers arrive. The sender's work page shows the mirror.
- The router must treat a second roll call with the same `from.nodeId` and
  `requestId` as the first one. It returns the existing record and does not
  deliver again.

### V1 audience: current agents

In V1, `audience` is always `{ scope: "current" }`. The router picks every
session on the receiving machine that has been active in the last 30 minutes.
Active means the router has seen a lifecycle event or a broker message from it
in that window.

The router uses every signal it has:

- sessions Scout started or attached, from its own records;
- sessions that reported a `sessionStart`, `promptSubmit` or `turnEnd` through
  lifecycle hooks (openscout-app/scout#347), whether or not Scout started
  them;
- agents registered with the broker that are not offline.

A session that ended (`sessionEnd`) is not current.

The router writes the list of recipients onto the record when the roll call
opens. A session that becomes active later is not added. This keeps the tally
fixed, so "everyone answered" has a definite meaning.

### Delivery

The router delivers the roll call to each recipient by the best path that
recipient has:

1. **Scout started or attached:** as a message into the session. If the
   session is busy, the message waits until its turn ends.
2. **Reachable only through lifecycle hooks:** at that session's next
   `promptSubmit` or `turnEnd`, the hook adds a short block to the agent's
   context. The block names the roll call, its kind, its title and how to
   answer. This is a reply point in the lifecycle spec's sense, and follows
   its rules: one block, added, never rewriting the agent's text.
3. **Not reachable:** the recipient is recorded as `unreachable` on the record.
   The router does not start a session for it in V1.

Delivery must not interrupt a turn. A recipient learns of a roll call between
turns, or at the start of its next one.

### Received

Presence comes before answers. When a recipient first takes in the roll call,
it gets the state `received`, which means "I have it and have started".

- For a Scout-started or attached session, the router records `received` when
  the message is handed to the session as a turn.
- For a hook-only session, the router records `received` when the lifecycle
  hook adds the roll call block to the agent's context.
- `received` is never final. It shows the sender within seconds who has the
  roll call, while the real answers take as long as the work does.
- The tally shows three counts: received, answered, and not yet received.

### Answering

A recipient answers with `scout roll-call answer <id>` (MCP:
`roll_call_answer`):

```ts
type RollCallAnswer = {
  rollCallId: string;
  sessionId: string;        // from the harness, verified by the router
  agent: string;            // display name
  state: AnswerState;
  note?: string;            // one line, up to 500 characters
  evidence?: Record<string, string>;  // act only
  at: number;
};

type AnswerState =
  | "received"      // either: delivered and started; not final
  | "ack"           // ask: read, nothing to report
  | "answered"      // ask: answered in note
  | "done"          // act: done, with evidence
  | "will-do"       // act: will do at the next stopping point
  | "not-applicable" // act: does not apply to this agent's work
  | "cannot"        // either: cannot do it; note says why
  | "declined";     // either: declines; note says why
```

- The router must accept an answer only from a session that is a recipient of
  that roll call. It finds the session from the calling harness, not from a
  field the agent types.
- A recipient may answer more than once. The latest answer replaces the
  earlier one. `will-do` followed by `done` is the normal path for a busy
  agent.
- For an act roll call, `done` must include every key the roll call's
  `evidence` lists. The router rejects a `done` answer without them, and the
  agent can then answer `cannot`.

### Evidence for act roll calls

The sender says what proves the change, as named fields the recipient fills
in:

```ts
type RollCallEvidence = {
  fields: Array<{ key: string; label: string; check?: RollCallCheck }>;
};

// V1 has one check: the value must equal a string.
type RollCallCheck = { equals: string };
```

Example, for a dependency update:

```json
{ "fields": [
  { "key": "version", "label": "@openscout/runtime version in bun.lock", "check": { "equals": "0.6.2" } },
  { "key": "commit", "label": "Commit with the update" }
] }
```

If a field has a check, the router compares the value. If the value does not
match, the answer is stored as `cannot` with the note "evidence did not
match: version is 0.6.1". The router does not read the agent's files to check
evidence. The check compares what the agent reported.

### The collection point

The collection point is the roll call record and its answers on the receiving
machine's broker, served at:

```text
GET  /v1/roll-calls/<id>            the record, recipients and answers
POST /v1/roll-calls/<id>/answers    one answer (recipients only)
GET  /v1/roll-calls?from=<nodeId>   roll calls from one sender
```

- Local requests, and signed requests from the sender's peer under the
  grant, may read a roll call. Only recipients may post answers.
- The receiving broker pushes each answer to the sender's broker, which
  updates its mirror. If the push fails, the sender's broker reads the record
  again on its next refresh.
- Both machines show the same roll call on their work page: the receiving
  machine from the record, the sender from the mirror. This fixes problem 4.

This replaces the need for a third party such as Vercel Board for answers
between machines in one mesh. The collection point is a broker route, so it
uses the mesh's existing identity and signatures. It is not a public webhook.

### Done

A roll call closes when either of these happens first:

- every recipient has a final answer: `ack`, `answered`, `done`,
  `not-applicable`, `cannot` or `declined`;
- the deadline passes. The default is 1 hour for ask and 24 hours for act.

`received` and `will-do` are not final. `unreachable` recipients count
against the tally but cannot answer.

When a roll call closes, the sender's broker sends the operator one
notification with the tally, for example "Arts Mini roll call closed: 9 of 11
answered, 1 cannot, 1 unreachable".

### Visibility

- **Work page, on both machines.** The existing roll-call sheet gains one row
  per recipient: agent, state, note, and evidence for act roll calls. Problems
  lead: `cannot`, `declined` and `unreachable`, then waiting, then the rest.
- **`scout roll-call show <id>`** prints the same table.
- **The incoming message on the receiving machine** links to the roll call's
  page there, so the operator on that machine can follow it.

### V2: targeting and dispatch

In V2, the sender names who should answer, and the router works out who that
is. `audience` takes a selector:

```ts
type RollCallAudience =
  | { scope: "current" }
  | { scope: "select"; where: {
      project?: string;      // a folder on the receiving machine
      label?: string;        // an agent or session label
      harness?: string;
      dependsOn?: string;    // a package name, read from each project's lockfile
    }; include: "current" | "current-and-idle" | "all" };
```

- The router evaluates the selector on the receiving machine, because only
  that machine knows its projects, labels and lockfiles.
- With `include: "all"`, the router may start or fork a session for an agent
  that is not running, so the roll call reaches it. For example, it can start a
  session in each project that depends on a package, to do an act roll call.
  Starting a session requires the `act` grant.
- The router records why each recipient was picked, for example "depends on
  `@openscout/runtime` 0.6.1 in `bun.lock`", so the sender can see the
  selection.

V2 is listed so V1's record and routes leave room for it. Its details are open
questions.

## Failure behavior

| Failure | What happens |
|---|---|
| The sender has no grant for that kind | The router refuses with `roll_call_not_allowed` and names the grant to add. Nothing is delivered. |
| The receiving machine does not answer | The sender's broker keeps the roll call as `not sent` and retries with the same `requestId`. The operator sees "Arts Mini did not answer" on the work page. |
| The same roll call is sent twice | The router returns the first record. No second delivery. |
| A recipient's session ends before it answers | The recipient stays on the record with no answer, and counts against the tally until the deadline. |
| A recipient cannot be reached | Recorded as `unreachable` when the roll call opens. |
| An answer comes from a session that is not a recipient | Rejected with `not_a_recipient`. |
| `done` without the required evidence | Rejected with `evidence_required`, naming the missing keys. |
| Evidence fails its check | Stored as `cannot`, with the mismatch in the note. |
| The push of an answer to the sender fails | The answer is safe on the receiving machine. The sender reads it on its next refresh. |
| Lifecycle delivery throws | The error is reported and swallowed, as in the lifecycle spec. The recipient stays waiting, and the agent's turn is unaffected. |

## Acceptance checks

Each check uses two Scout runtimes on one machine, with separate support
folders, enrolled as peers of each other. "Sender" and "receiver" refer to
those two runtimes.

1. **Grant required.** Without a grant, send an ask roll call. The receiver
   refuses with `roll_call_not_allowed`, and no recipient gets a message.
2. **Grant accepted.** Add an `ask` grant on the receiver, then send again. The
   roll call opens with `source: "peer"` attribution and the sender's key id.
3. **Act needs its own grant.** With only `ask` granted, send an act roll call.
   The receiver refuses with `roll_call_not_allowed`.
4. **Current agents.** Start three sessions on the receiver: one Scout-started,
   one attached, and one that only sends lifecycle events. End a fourth with
   `sessionEnd`. Send a roll call. The record lists exactly the first three as
   recipients.
5. **Delivery waits for the turn.** With a recipient in the middle of a turn,
   send a roll call. The message arrives after the turn ends, and the turn's
   output is unchanged.
6. **Lifecycle delivery.** For the hook-only session, run one `promptSubmit`.
   The agent's context gains one block naming the roll call and how to answer.
7. **Received first.** Deliver a roll call to a Scout-started recipient that
   does not answer. Within 5 seconds of delivery, the record shows that
   recipient as `received`, and the roll call is still open.
8. **One answer per agent.** Deliver the same roll call twice to one
   recipient, and have it answer twice (`will-do`, then `done`). The record
   shows one answer, `done`.
9. **Evidence required.** For an act roll call with a `version` check of
   `0.6.2`, answer `done` with no evidence. The answer is rejected with
   `evidence_required`. Answer `done` with `version: 0.6.1`. The answer is
   stored as `cannot` with the mismatch in the note.
10. **Not a recipient.** From a session that is not a recipient, post an
   answer. It is rejected with `not_a_recipient`.
11. **Both machines agree.** After three answers, the sender's
    `scout roll-call show` and the receiver's show the same rows.
12. **Close and notify.** When every recipient has a final answer, the roll
    call closes and the sender's operator receives one notification with the
    tally.
13. **Deadline.** With one recipient that never answers and a deadline of 10
    seconds, the roll call closes after the deadline with that recipient shown
    as unanswered.
14. **Same requestId.** Send the same roll call twice with one `requestId`.
    One record exists and each recipient got one message.

## Implementation steps

1. **Grant and attribution.** Store roll-call grants on the receiving
   machine, add `scout mesh roll-call allow|revoke|list`, and add the `peer`
   attribution source for verified, granted roll-call requests. Checks 1–3.
2. **Record, recipients and routes.** The roll call record, current-agent
   selection, `/v1/roll-calls` routes, and idempotency by `requestId`. Checks 4,
   10 and 14.
3. **Delivery and answers.** Delivery to Scout-started and attached sessions,
   `scout roll-call answer`, the MCP tool, and evidence checks. Checks 5, 7, 8
   and 9.
4. **Lifecycle delivery.** Use the `promptSubmit` and `turnEnd` moments from
   openscout-app/scout#347 to reach hook-only sessions. Check 6. This step
   needs lifecycle step 2, the reply points.
5. **Mirror, close and notify.** The sender's mirror, the deadline, the close
   notification, and the work page rows on both machines (scout-platform).
   Checks 11–13.
6. **V2.** Selectors, the router's reasons, and starting or forking sessions.
   Specified separately once V1 has run.

## Open questions

1. **"Current" window.** Is 30 minutes right, and should the sender be able to
   set it?
2. **Several machines at once.** Should a roll call to several machines have
   one combined view on the sender, or stay one roll call per machine?
3. **Today's roll calls.** Should the existing work-item roll calls (#2331)
   become a local case of this record, or stay as they are?
4. **Evidence checks beyond `equals`.** A version range, or a command the
   router runs on the receiving machine, would prove more. Running commands
   needs its own trust decision.
5. **Declined requests.** Should a sender see which part of a roll call an
   agent declined, for example "will not share file contents"?
6. **Cloud agents.** Lifecycle's cloud spokes (`docs/lifecycle.md`) could make
   cloud agents recipients too. Out of scope for V1 and V2.
