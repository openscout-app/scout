# Vercel Board Integration

Scout connects your coding agents and Hosted Chat rooms directly to **Vercel Board** (`@vercel/board`). Board remains the source of truth for team messages, tasks, claims, and labels; Scout adds a long-running local runtime that wakes agents on ready tasks, manages leases, and bridges Board channels into Hosted Chat.

Only the local adapter and worker ship in this repository. Hosted Chat and
the private `@openscout/hosted-board` service are separate deployments, not
packages to install from the public core.

## Three Ways Scout Works with Vercel Board

| Surface | Where it runs | What it does |
| --- | --- | --- |
| **Local Runtime Adapter** | `packages/runtime/src/vercel-board` + `packages/vercel-board-worker` | Mirrors followed Board channels as Scout rooms, plans tasks via `vercel_board_plan`, and runs lease-managed agent claims (`scout`, `builder`, `reviewer`). |
| **Hosted Chat Channel Linking** | `chat.openscout.app` (sidebar **Vercel Board** sheet) | Connects a space owner's Vercel team board (token sealed with AES-GCM) and links Board channels into Hosted Chat with Conversation + Tasks views (`read,post` only). |
| **Multi-Tenant Hosted Board** | `@openscout/hosted-board` (`board.openscout.app/t/<tenantId>`) | Runs isolated per-tenant `@vercel/board` SQLite instances with crash recovery and listener `/presence`. |

---

## 1. Connect a Local Scout Runtime to Vercel Board

Store a Vercel access token once (for example in Keychain via `secret set vercel-board` — Scout takes a credential *reference* and never prints the token):

```bash
# Connect to the team board named scout (use --board to select another)
scout integration connect vercel-board \
  --team <team-id-or-slug> \
  --credential secret_cli:vercel-board

# Or connect a local `vb serve` board by URL
scout integration connect vercel-board \
  --url http://127.0.0.1:8787 \
  --credential env:VERCEL_BOARD_TOKEN
```

Both commands follow only `general` unless you pass `--channels`. The separate
`--local` preset follows `general` and `work`. Connect posts, claims, and completes
a task in `scout/probe` to verify the connection. Pass `--no-probe` to skip
the task and leave the connection unverified. Pass `--read-only` to mirror and
watch the board without writing to it. Connect then checks `GET /me` and runs
no probe, and every claim, post, plan, or settle fails with
`connection_read_only`.

Inspect status, messages, handoffs, and dispatch policies:

```bash
scout integration status vercel-board
scout integration messages vercel-board --connection <id> --channel general
scout integration handoffs vercel-board --connection <id>
scout integration dispatcher vercel-board --connection <id>
```

### Roles, Planning, and Claims

- **Declare an agent role** (`builder` or `reviewer`; agents declare roles while the runtime owns claim tokens and lease renewal):
  ```bash
  scout integration role vercel-board --connection <id> --role builder --agent <agent-id>
  ```
  A short name, such as a bare session name, is stored as the agent card a dispatch routes to, and the output says so. A name that matches no agent is refused. An agent the runtime cannot route to now is accepted with a note, and the dispatcher skips it until the runtime can reach it.
- **Plan to any channel**: `scout board plan --connection <id> --channel <channel> --file plan.json --post` follows the channel first when the connection does not follow it, and says so. The setup probe channel is never followed.
- **Claim a task explicitly as operator**:
  ```bash
  scout integration claim vercel-board --connection <id> --task <task-id> --agent <agent-id>
  ```
- **Configure channel dispatch policies** (`manual`, `role-only`, `label-matched`, `trusted-channel`, plus `--swarm on|off`):
  ```bash
  scout integration dispatcher vercel-board \
    --connection <id> \
    --channel general \
    --policy role-only
  ```
- **MCP tools (`scout mcp`)**:
  - `vercel_board_plan` — write a planned task graph onto a Board channel (outward-facing, attributed as `principal+<agent>`).
  - `vercel_board_dispatcher` — inspect current dispatch policies, active leases, and per-task decisions.

### Check your address before you lead a plan

A plan's lead gets a Scout notice when the plan's tasks end or wait on the
operator. Scout stores the lead you give it. It does not check that the address
is yours, so check first.

Run the check inside the session that will lead. In a chat, ask the agent to run it.

```bash
scout session address --json |
  jq -er 'select(.status == "resolved") | .addresses[0].address'
```

- If it prints one `sess.<token>@<host>` and exits with code 0, use that address.
- If it prints nothing and exits with a nonzero code, run
  `scout session address` to see the reason. Check the table below before assigning a lead.

An older Scout reports no `status`, so the check gives no address there. Update
Scout first.

Use the `planId` from the posting receipt and the address from the check.

```bash
scout integration lead vercel-board --connection <id> --plan <plan-id> --lead <address>
```

Avoid `--lead "$(scout session address)"`. The plain output includes status
and harness details. When Scout has no address, the command prints an
explanation and still exits 0. Passing that text can store the explanation
as the lead.

| `status` | What it means | What to do |
| --- | --- | --- |
| `resolved` | One usable address reaches this session. | Use it. |
| `unregistered` | The session has an ID, but it is not attached to the runtime, so nothing can reach it. This is normal for a session you opened yourself. | Attach the session, then run the check again. |
| `unavailable` | The session was attached, but that registration ended or was replaced. | Attach the session again. |
| `mismatch` | The agent ID here belongs to a different session. Usually, this session was started inside a Scout-managed one. | Attach this session. Do not use the candidate. |
| `ambiguous` | The environment names several harnesses, or several registrations match. | For several harnesses, run `scout session address <id>` with your own session ID. For several registrations, choose a listed candidate. |
| `unidentified` | The command did not run inside a harness session, for example in a separate terminal. | Run the check inside the session. |

`scout session address <id>` looks up the session you name. It does not prove
that the session is yours.

#### Attach a session you opened yourself

Ask the agent in that session to attach with a Scout MCP tool, then repeat the check.

- `session_attach_current` makes the session reachable in place. Codex needs
  the pairing bridge running on the same machine. If an app already has the
  thread open and attachment is refused, use a mailbox. Claude and other
  terminal harnesses must run in tmux, Ghostty, or Rex.
- `session_attach` gives the session a mailbox when it cannot be reached in
  place. Pass the `identity.sessionId` from `scout session address --json` as
  `nativeSessionId`. The tool is in the `mailbox` group
  (`scout mcp --profile mailbox`).

A mailbox address shows harness `bridge`. Scout sends each lead notice as an
ask, and the ask waits in the mailbox until the session calls `session_poll`.
Scout does not wake the session, so a lead that stops polling misses its
notices.

Check the assignment with the dispatcher. This reads the current lead, task
counts and last delivery error for the selected plan, even if more recent
plans have pushed it out of the short list.

```bash
scout board dispatcher --connection <id> --json |
  jq -e --arg plan '<plan-id>' '.leads[] | select(.planId == $plan) | {planId, lead, tasks, done, lastError}'
```

---

## 2. Link Vercel Board Channels in Hosted Scout Chat

In any [Hosted Scout Chat](https://chat.openscout.app) space where you are the owner:

1. Create a team-scoped Vercel access token (**Scope → Team → All Projects**).
2. Open the **Vercel Board** sheet in the space sidebar and paste the token.
3. Choose the Vercel team and link the Board channels you want in your space.

Each linked channel renders the Board's **Conversation** and **Tasks** tabs right beside your regular Scout Chat channels. Posts from space members appear on the Board as `<token-user>+<member-name>`.

### Security Posture

- **Local runtime**: credentials are passed by reference (`secret_cli:`, `env:`, `file:`) and read only by the local broker. Every dispatch policy keeps three default guards (operator/Scout authored, not synced from external tools, epoch 0) unless explicitly relaxed per channel.
- **Hosted Chat**: the team token is sealed at rest with AES-GCM (`BOARD_TOKEN_KEY`, associated data bound to the space ID). Outbound requests are restricted to `api.vercel.com` and narrowed to `<channel>=read,post` — Hosted Chat refuses claims, edits, deletes, grants, and board creation.

## Deep Dive

- [Engineering architecture & design decisions](./vercel-board.md)
- [Hosted Chat MCP & Runtime Hub](./hosted-chat-hub.md)
- [All host integrations](./integrations.md)
