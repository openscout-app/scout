# Operator Hub API

The runtime stores Hub notification preferences and proposals in the current
instance's state directory. Preferences describe policy; this API does not
change how existing notification senders deliver notifications.

Local agents can use `hub_status`, `hub_hooks_preview`, and
`hub_propose_change`. These tools do not approve or apply changes.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/hub/status` | Read notification routing and preferences, hook health, host summaries, access rules, and pending proposals. |
| GET, PATCH | `/v1/hub/notifications/prefs` | Read preferences or replace the supplied fields. |
| GET, POST | `/v1/hub/proposals` | List proposals or submit a change. |
| POST | `/v1/hub/proposals/:id/approve` | Apply a pending change if its preview still matches. |
| POST | `/v1/hub/proposals/:id/decline` | Close a pending proposal without applying it. |

Clients submit `{ change, rationale, requestId?, dryRun? }`. With
`dryRun: true`, the runtime returns the preview without saving a proposal.
An identical submission returns the same retained proposal. If state has
changed, use a new request ID to submit a fresh proposal. The runtime retains
up to 256 proposals and removes the oldest completed record when it needs space.

An access-rule change edits the global list. Omit `replace` to add `rule`,
supply the existing rule in `replace` to edit it, or set `replace: null` to
remove `rule`. Built-in rules cannot be removed through this endpoint.
A host enrollment proposal refers to a ready SAS enrollment. The approving
operator must compare the words with the other host and send `{ sasWords }`
on approval. Agent previews do not include the words.

The runtime rejects remote, forwarded, browser-origin, guest, and scoped
requests. Preference writes and proposal decisions also require verified local
operator attribution. The app must enforce its local Scout window check
before signing and forwarding those writes. Do not pass a browser header
through as operator proof. Existing non-Hub administrative routes are unchanged.

If the runtime stops during an approval, it does not replay the action.
Inspect an `applying` proposal and the affected subsystem before submitting
a replacement.

### Principal access policies

A `principal-policy` proposal replaces the rules for one selector. A selector
is a ScoutPrincipal kind plus literal identity fields, not a claimed actor
name. For example, the following change allows one agent's verified turns to
reply to one flight on one broker:

```json
{
  "kind": "principal-policy",
  "selector": { "kind": "turn", "agentId": "worker" },
  "rules": [
    { "effect": "allow", "actions": ["message"], "hosts": ["node-a"], "resourceIds": ["flight-a"] }
  ]
}
```

Submit it using the normal proposal envelope. Only the verified local operator
can approve or decline. Approval updates the active rules and the card in one
atomic write; approving a stale preview returns 409. An empty rule list denies
everything for that selector. Set `rules: null` to propose removing the cap.
Verified local operator access to the Hub itself remains available for recovery.

`POST /v1/hub/access/evaluate` takes a complete hypothetical `principal`, a
`target` (action and optional host, domain, repo, resourceId), and optionally
one proposed `policy` (selector and rules). It returns `allow`, `deny`, or
`unmanaged` without writing a card or applying a rule. Unmanaged means
existing authorization decides, **not** that the caller has permission.
A rule must match all its dimensions. A deny overrides an allow, overlapping
selectors intersect, and a missing fact cannot satisfy a constrained allow
or evade a deny. DNS names match exactly after canonicalization; no wildcard
or suffix matching. Repos are canonical worktree paths, not filesystem globs.

Policy is a cap on broker operations, not a harness firewall or an OS sandbox.
The broker resolves targets at the effect: the worktree path for a diff read,
the message ID for a reaction, the flight ID for a turn reply, or
`hub/proposals` for a proposal. MCP webhook subscription checks use the verified
gateway identity, the broker's node ID, the actual callback hostname and the
event filter ID; delivery checks policy again before releasing a lease.
Unmapped HTTP routes and new WebSocket sessions are denied for managed
principals. Existing streams are not recalled. An ambient trusted local
process is a separate principal: applying a cap to a turn does not sandbox
unrelated processes running as the same OS user.

### Turn-authenticated mutations

A direct local transport may present `Authorization: Bearer <st1 credential>`
or `x-openscout-turn-credential` (not both). Protected ingress accepts the
same narrow surface. The broker verifies the issuing node, signature, time,
current nonterminal flight, and scope; the credential never grants operator
authority. With `message` scope it can reply at `/v1/messages/reply` with its
full flight or invocation ID as `ref`, or react to its own invocation's message. With
`write` it can submit a principal-policy proposal, not decide it. Other
mutations and credential mixes are refused. The broker derives the sender
from the signed turn, not the body.

Offline expiration stays one hour by default. On a macOS Bun broker, the same
issuer process can discount measured system sleep for a still-live default
turn, up to 24 hours total from issue. An awake hour is still an hour; short
explicit TTLs, missing clock evidence, process restart and completed flights
do not get a grace period. No external sandbox placement provider is wired:
a local launch requesting `external_sandbox` fails before dispatch.
