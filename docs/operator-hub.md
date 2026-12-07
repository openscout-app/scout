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
