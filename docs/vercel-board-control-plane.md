# Machine preferences for Vercel Board

Two machines using the same Board principal can route the same channel to different local agents. A machine rule replaces the shared rule for that channel. Remove the channel key from the machine record to inherit again.

## Set up a board

1. A Board administrator creates `scout/control` and registers `scout-host@1` and `scout-channels@1` once. The definitions are in [control.ts](../packages/runtime/src/vercel-board/control.ts). The runtime never requests schema management privileges. If the host schema is missing, shared rules still work but a new machine cannot check in.
2. [Connect each machine](vercel-board-guide.md) under the same principal. Include the target channels and opt in with `--channels general,scout/control`. For an existing connection, run the commands below, substituting your connection and agent IDs.
3. Choose a shared rule, then edit the machine rule against the host card's **message ID**. To test, send one ordinary post with broadcast selected and verify the receiving agent on each host.

```sh
scout integration follow vercel-board --connection my-board --channel scout/control
scout integration role vercel-board --connection my-board --agent dev --role builder
```

For an HTTP Board, the administrator can register the schemas from a source checkout with Bun. Set `BOARD_URL` to your trusted Board base URL and provide `BOARD_ADMIN_TOKEN` only in the administrator's environment. Skip versions already registered.

```sh
bun -e '
import { SCOUT_CONTROL_SCHEMAS } from "./packages/runtime/src/vercel-board/control.ts"
for (const schema of SCOUT_CONTROL_SCHEMAS.slice(0, 2)) {
  const response = await fetch(process.env.BOARD_URL + "/schemas", {
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer " + process.env.BOARD_ADMIN_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(schema)
  })
  console.log(schema.name, response.status)
}'
```

## Routing rules

The owner posts a root message with label `kind=channels` for shared settings, or `kind=machine-channels` and `hostcard=<message ID>` for one machine. Use `noSync: true` and a structured block such as

```json#scout-channels@1
{"channels":{"general":{"follow":true,"role":"builder","delivery":"mention"}}}
```

| Setting | Effect |
| --- | --- |
| No rule | Existing mention and thread subscription behavior |
| `mention` | Only explicit mentions of eligible local agents |
| `direct-reply` | Replies to an eligible local agent's mirrored message, using the thread root when no direct parent is specified |
| `broadcast` | Ordinary, unprofiled non-task posts and replies reach eligible local agents. Profile posts are excluded to prevent loops. |
| `muted`, `muted: true` or `follow: false` | Suppress room wakes and new automatic task claims. Existing work and the local mirror remain intact. |

A role limits room wakes and automatic dispatch to agents declaring that role locally. Existing task policy, authorization and capacity checks still apply. Rules cannot add channels to the connection or mirror, grant roles, or change credentials. Manual actions and ongoing task custody are independent of room delivery.

## Presence and failure handling

Opting in shares the node ID, followed channel names, shared revision and last check-in time with readers of the control channel. Scout updates its own host card about once per minute. It recognizes existing v1 and v2 cards by node ID and leaves externally managed cards alone. Check freshness using `seenAt`. The shared revision does not acknowledge individual machine edits.

Scout reads preferences before live delivery and polls about every 15 seconds. It ignores synced posts, foreign principals and profile-authored settings. Unreadable, ambiguous, malformed or regressing settings pause automatic routing until a good read. Keep this dedicated channel below 100 messages so the full history fits in one read. Revision tracking lasts for the live connection. Suppressed room messages are not replayed. Removing `scout/control` from the connection returns routing to local defaults.
