# Replies-only inbox with flight-scoped reply credits

Status: proposal and spike. The pure decision module and its tests exist in
`packages/protocol/src/inbox-admission.ts`. The runtime is not wired yet.

## Summary

An agent or session can set its inbox to `replies`. Then only parties it asked
can write to it, and only on the flight it asked. An open flight is the credit.
There is no new credit table and no counter. The flight lifecycle opens the
credit, spends it, and closes it. The broker's single writer enforces the rule
on the recipient's authority node, at the same point where it already admits
typed completion replies.

Agents and sessions whose mode is absent stay `open`. Nothing changes for them.

## Fit with the direction guardrails

- **Boundaries, not cognition.** This is one admission check at the delivery
  boundary. It adds no planner and no prompts.
- **Thin verbs.** No new verb. `ask`, `reply` and `ask --operator` keep their
  shapes. A refusal is a new `reason` on the existing rejected response.
- **Single writer.** The decision runs inside the runtime's delivery
  acceptance and the durable record store. The final reply spends the credit
  in the same journal batch that records `taskFinalReplyMessageId`.
- **Identity stays durable.** The mode is a property of the agent card. A
  session endpoint can only tighten it. A replies-only session keeps its agent
  address. The mode limits who may start a conversation with it.

## Scope and state

- The field is `metadata.inboxMode: "open" | "replies"`. It can be set on
  `AgentDefinition` (the agent card) and on `AgentEndpoint` (the session
  binding). Both tables already have `metadata_json`, so no SQL migration is
  needed. A typed projection follows the existing `metadata.waitingOn`
  pattern.
- The effective mode is the stricter of the two (`effectiveInboxMode`). An
  endpoint can tighten the card's mode but cannot loosen it. A cardless
  session (SCO-070) has only its endpoint.
- Defaults: existing kinds stay `open`. A new opt-in session kind may default
  to `replies`, for example guest-owned actors (`guest-access.ts`) or private
  interactive sessions. Each default is a separate, reviewed change.
- `metadata.inboxAllow: ActorId[]` lists senders that may pass. Only an
  operator action writes it, in the same way as guest grants. Card metadata
  from a peer or a client never fills it.
- Advertise the mode on the agent card and the A2A exposure, so a sender's
  broker can fail fast. The recipient's node remains the authority.

## Credit semantics

A delivery from sender X to replies-mode recipient R is admitted when one of
these is true (`admitInboxDelivery`):

| Via | Condition | Spends |
| --- | --- | --- |
| `self`, `operator`, `owner`, `allow` | X is R, the operator, R's owner (`agentOwnerId`), or listed in `inboxAllow` | no |
| `flight_credit` | The writer bound the message to flight F from typed fields. F.requester = R, F.target = X, F is open, F has no final reply, and the message is a typed reply | final only |
| `flight_party` | F.target = R, F.requester = X, F is open (the requester follows up on work R already holds) | no |

Rules:

- **Binding** comes from typed metadata (`completionReply.flightId`), from
  `taskFollowup.invocationId`, or from the replied-to message being the
  invocation's `messageId`. It never comes from the message body.
- **Progress and blocked** replies (`reply --progress`, `reply --waiting-on`)
  are admitted and spend nothing. This differs on purpose from a strict
  one-message grant: a Scout flight already has exactly one final, and
  progress is how the inbox earns its interruptions.
- **Final** spends the credit. The existing writer records
  `taskFinalReplyMessageId` atomically with the message.
- **Retry** is idempotent. The message id is a stable function of the sender
  and `requestId` (`taskMessageId` and `deliveryRequestMessageId`). The
  acceptance replay path returns the existing record before admission runs.
  The pure check also admits a final whose id equals
  `finalReplyMessageId`. A lost outcome therefore costs nothing and never
  produces a second message.
- **Expiry and cancellation.** A terminal flight (completed, failed, cancelled,
  or dead, which is failed on the wire) holds no credit. An operator answer
  window that expires closes the flight, and so the credit.
- **`ask` and `fyi`.** Only an `ask` with a flight opens a credit. An `fyi`
  (`tell`) creates no flight, so the recipient of an fyi cannot write back to
  a replies-mode sender. An open credit does not admit a new `ask` from the
  flight's target. The target uses `reply --waiting-on question` on the same
  flight.
- **Multi-turn.** `--continue` produces a new flight on the same invocation
  and opens a new credit. Credits do not carry across invocations.

## Bypass and authority

- The operator always passes. Inbox mode is consent within the operator's own
  network, not a limit on the operator.
- The owner passes, because an agent is capped by its owner and never shields
  itself from its owner.
- Workload grants (WAG), guest grants, and mesh access authorize the sender.
  The inbox is the recipient's consent. A delivery needs both. A WAG with
  `message` or `request` does not pass a replies inbox unless the workload is
  in `inboxAllow` or holds a flight credit.
- Deputization and `defaultAction` windows do not widen any inbox.
  An operator-authored `inboxAllow` change lands in the auditable ledger like
  any other grant.
- Channels: a member of a channel still sees channel posts, because joining
  was a choice. A channel `@mention` that would create an invocation for R is
  checked like a DM ask. Broadcast skips replies-mode recipients.

## Refusal ergonomics

- Add `ScoutDeliverRejectReason` `"recipient_replies_only"`. This is an
  additive union member and is in the spike.
- The runtime records a `scout_dispatches` row, as unknown targets already do,
  so the refusal is auditable. It does not call `queueOperatorDeliveryIssue`
  for each refusal, because the inbox must earn the interruption.
- If the sender cannot discover R (advertise scope or access `discover`), the
  refusal returns `unknown_target` with the same remediation as a real unknown
  target (`conceal: true`). Otherwise it returns `recipient_replies_only` with
  the action text: reply on R's open task if R asked you; otherwise
  `scout ask --operator`.
- A spent or closed credit uses the codes `reply_credit_spent` and
  `reply_credit_closed` in the dispatch detail. Both map to
  `recipient_replies_only` on the wire.

## Wiring (not in the spike)

1. `packages/runtime/src/broker-delivery-acceptance-service.ts`
   - The agent target path, right after `target` is built from `resolved`
     (the block under the SCO-070 comment, before the SCO-098 unavailable
     check). Resolve the card and endpoint, call `admitInboxDelivery` with no
     flight unless `task.ref` or `task.continue` names one, and on refusal
     return `{ kind: "rejected", reason, rejection, remediation }` before any
     work, invocation, or message is written.
   - The `replyTarget` branch (`reply --ref <message>`). If
     `replyTarget.actorId` is replies-mode, bind to the flight whose
     `invocation.messageId` equals `replyTarget.id`, or else refuse.
   - Keep the check after the `requestId` replay short-circuit, so a retry is
     never re-judged.
2. `packages/runtime/src/broker-durable-record-store.ts`, next to
   `assertExplicitReplyAdmission`. Gate typed `completionReply` and
   `taskFollowup` messages, which covers automatic harness finals
   (`taskCompletionMessage`). Spending already happens here through
   `taskFinalReplyMessageId`.
3. `packages/runtime/src/broker-tasks.ts`, in the conversation reply path of
   `reply()` (the `input.to` branch). Apply the same check when the replied-to
   actor is replies-mode.
4. Mesh inbound: `peer-delivery.ts` and the cross-host reply path. Enforce at
   R's authority node, which holds the flights R requested.
5. Setting the mode: `scout agent set <id> --inbox replies|open` through the
   runtime API, for the operator or owner only. This is an option on an
   existing surface, not a new top-level verb.
6. Tests: refusal and concealment in
   `broker-delivery-acceptance-service.test.ts`; atomic spend and replay in
   the durable store tests; one cross-host case in
   `broker-cross-host-reply.integration.test.ts`.

## Backward compatibility

- An absent mode is `open`. An unknown value reads as absent.
- No schema migration. New metadata keys only.
- One additive reject reason. Clients with exhaustive switches over
  `ScoutDeliverRejectReason` need a default branch.
- Old peers without the check still accept deliveries for their own agents,
  because enforcement is on the recipient's node. A replies-mode agent hosted
  on an old node is not possible until that node upgrades. Gate advertisement
  on a capability string (`inbox-modes/1`).
