# Operator Attention And Unblock

Scout should treat "needs the human" as a first-class product state, not as a side effect of whichever harness happened to print the prompt.

This doc records the current posture and the next implementation steps for approvals, questions, waiting states, permission prompts, and notifications.

## Principle

Scout can only own data that enters Scout. Session events, broker messages, collaboration records, and Scout-created invocation state are first-party data. Native harness prompts that happen above Scout, such as an MCP client asking whether to allow a tool call, are not visible until the host forwards them or exposes a hook.

The operator-attention model should make that boundary explicit:

- Project attention from first-party session state when Scout already sees the event.
- Ingest host-level permission prompts through a host integration, not by pretending the MCP server can see a request that the host intercepted before the server was called.
- Record durable broker unblock requests for anything that can outlive a single session frame.
- Route notifications from the runtime/session attention model, with dedupe and clear ownership.

The Shared Interaction Model defines
the target handoff contract across Scout and external personal-agent interfaces:
one decision reference, an explicit next actor, action or artifact revision
binding, verified response authority, and a result returned to the waiting work.
Each surface presents the same decision according to its audience. Displaying
or dismissing it does not answer it. These are design requirements; current
coverage below does not yet provide the complete cross-surface lifecycle.

## Agent-originated operator tasks

Agents use `ask --operator` for human-owned tasks. A question always requests
a push and remains tracked until answered, expired or cancelled.
`--default-action "X"` lets work proceed: an unanswered task completes as
`proceeded with default` at the answer deadline (default 30 minutes;
`--window` is seconds). A late answer is delivered as a marked follow-up.

News uses `ask --operator --fyi` and creates no task. It requests no push
unless `--notify` is present. That flag requests interrupting priority;
default-action tasks request normal priority. APNs enforces the stored policy.
The apps adopt the notification policy after core lands.

A receipt confirms durable recording separately from an unconfirmed push
request. Device permissions, settings and transport still determine delivery.

## Ready: tasks the operator is waiting on

The operator marks a task they want to hear about when it is done. The mark is
`notify` on an agent task: `scout ask --to <agent> --notify`, or MCP `ask` with
`notify=true`. An agent that dispatches work on the operator's behalf can set
it too. The operator, or the task's asker, can set or clear it later on a task
that has not finished with `POST /v1/tasks/notify` `{ ref, notify }`. Unmarked
tasks behave as before. Use the mark only for work the operator is waiting on;
an ask already returns on acceptance, so `--notify` is not how to make an ask
asynchronous.

When a marked task's flight finishes (a final reply, or a reply waiting on
review), the flight writer records Ready on the flight:

- `metadata.ready`: `{ state: "ready", at, summary, nodeId }`. `summary` is the
  first prose line of the agent's reply.
- `metadata.nextMoveOwnerId`: the operator.

The runtime decides this from the flight's state, never from the reply's
wording. Ready is separate from done and stays until the operator acts. When
the task has a work item, the item also lands in `review` with
`acceptanceState: "pending"` and the operator as the next move.

The runtime that wrote Ready sends one push through the operator attention
service, keyed by the flight id, so a flight rings once. If the agent has an
open operator question or permission, that request owns the ping and Ready
does not ring.

The operator has three moves, all through `POST /v1/tasks/ready/decide`
`{ ref, decision }`. The route is machine-local and operator-only.

- `done`: the task is finished. Ready ends for good (`state: "done"`,
  `doneAt`), no turn starts, and the work item closes with a `done` event; a
  review it was in counts as accepted. A flight still waiting on review
  completes. The work item stays open while a newer turn on it is running, or
  when a Board owns it. Sending `done` again returns the same answer.
- `continue`: "Continue" goes into the same session. An open task gets a
  follow-up that starts its next turn. A finished task gets a successor in the
  same session, still marked `notify`, and bound to the same work item. The
  next move goes back to the agent, and the work item returns to `working`
  with an `accepted` event.
- `hold`: Ready leaves the operator's list but stays on the flight
  (`heldAt`) and findable. The work item gets a `dismissed` event. A later
  change to the work item brings it back (`taskReadyListed`).

Ready is not the board station `ready` (planned and ready to start).

## Alertable Events

Session attention already covers:

- `approval`: an action block is awaiting approval and can be approved or denied.
- `question`: an agent question is awaiting an answer.
- `failed_action`: a recent action failed.
- `failed_turn`: a recent turn failed.
- `session_error`: the session itself is in error.
- `native_attention`: adapter/provider metadata says the native harness needs input.

Broker and collaboration attention should cover:

- `question.open`: an answer is owed.
- `question.answered`: the asker needs to close or reopen.
- `work_item.waiting`: a named dependency or actor owns the next move.
- `work_item.review`: a reviewer owes accept/reopen feedback.
- `flight.failed` / `flight.cancelled`: an ask did not complete.
- `flight.completed`: notify only when the caller requested callback semantics.

Host-level unblock attention still needs explicit ingress:

- Codex approval prompts raised by the Codex host.
- Claude permission prompts raised by the Claude host or companion integration.
- MCP client pre-tool permission prompts.
- Local system permissions needed by Scout itself, such as notifications or APNs setup.

## Attention Retirement

Attention means a human is blocking work now, not that a collaboration record
was alertable at some point in its history. The web fleet projection therefore
retires collaboration-record attention when the record has not moved for seven
days (`ATTENTION_STALE_AFTER_MS`). A retired record keeps its state, history,
and conversation link and remains available through work and follow surfaces;
retirement neither deletes it nor changes a runtime-owned record.

The projection applies this age bound to every eligible collaboration state,
including `waiting` and `review`. Any later runtime-owned movement updates the
record and, if it remains otherwise alertable, makes it eligible for attention
again. Rows with the same title and owner are collapsed after the age bound,
keeping the most recently updated live row, so an old duplicate cannot hide a
current handback.

## Current Coverage

Implemented now:

- Runtime session attention projection exists in `packages/runtime/src/session-attention.ts`.
- Runtime-owned durable `unblock_request` records and events remain a planned
  integration boundary. The current protocol/runtime source does not expose
  that lifecycle; MCP feed schemas mentioning the kind are not an implementation.
- Mobile bridge inbox now uses session attention instead of approvals only.
- Bridge websocket now emits `operator:notify` for any projected session attention item.
- APNs alert routing now sends inbox alerts for any projected item.
- iOS Inbox can decode and display approvals, questions, failures, session errors, and native attention.
- Approval actions remain approve/deny.
- Non-approval attention items provide `Open Session` and local `Dismiss`, so no attention item is a dead end.
- The iOS tRPC route map includes `question/answer`, so timeline question blocks can use the existing answer-question bridge path.
- Scout MCP `ask` supports `replyMode: "notify"` and emits `notifications/scout/reply`.
- The optional [Linux Omarchy notification observer](linux-desktop.md) presents
  live broker communication, declared operator needs, delivery failures,
  operator-owned collaboration waits, and requested completion callbacks.
  It has separate inbound/outbound, attention, scope, and preview controls.
- Scout MCP exposes operator questions, default actions and FYIs through `ask`.
  Tracked operator tasks use `reply` for their answer. FYIs create only a message.
  APNs uses stored notification policy and does not embed authored content.
- Web operator attention reads pairing-session approvals and collaboration
  attention. It must not be described as reading durable broker unblock requests
  until that record lifecycle exists.
- Managed Claude sessions rely on host or companion permission capture; Scout
  does not install Claude project hooks.
- Active managed Claude tmux sessions project a currently visible permission
  confirmation from the pane into web agent and operator attention. This is a
  live host projection, not a durable broker record.

Not done yet:

- Answering `question` items from the iOS Inbox.
- Host-level capture beyond managed Claude tmux and owned Codex command/file
  approval requests, including non-tmux Claude, attached foreign Codex, ACP
  attention bridging, and MCP client permission prompts.
- General desktop/web notification sinks for session attention beyond the
  optional Linux broker-event observer.
- Cross-device read/dismiss/decision synchronization beyond the current inbox item refresh. Current non-approval dismiss is intentionally local-only.
- Dedicated desktop/web signal presentation, coalescing, and per-agent signal
  policy beyond the existing push-relay rate limits.

## Practical Recovery Guidance

When an operator prompt appears stuck, first classify where the prompt lives:

- Scout-owned session question or action approval: answer or decide it through
  the Scout surface that rendered it.
- Broker unblock request: use the rendered action, or inspect the request by id
  before dismissing it.
- Host-side approval prompt: open the host UI or rely on a host integration that
  forwards the prompt into Scout. An MCP server cannot observe a prompt the host
  intercepted before the tool call reached the server.
- Long-running agent work: mark the work item or flight waiting with the human
  or dependency as next owner instead of leaving the caller blocked.

## Durable Unblock Model

Planned: runtime-owned unblock records for human actions that may outlive a
single websocket frame. This record lifecycle is not implemented in the current
protocol/runtime. Existing session attention and collaboration records remain
the implemented foundations; the fields below describe the target model.

Fields include:

- `id`
- `source`: `session`, `broker`, `host`, or `system`
- `kind`: `approval`, `question`, `permission`, `waiting`, `review`, `failure`, or `setup`
- `status`: `open`, `notified`, `resolved`, `denied`, `expired`, or `dismissed`
- `ownerId`: usually `operator`
- `sourceRef`: session/turn/block, flight, work item, or host request ids
- `title`, `summary`, `detail`
- `risk`
- `actions`: typed action affordances such as approve, deny, answer, open, retry, or dismiss
- `createdAt`, `updatedAt`, `resolvedAt`

The session inbox can continue projecting lightweight items, but durable host and broker waits should be represented by this record so a reconnect, another device, or a later agent can reason about what is still open.

## Implementation Path

1. Keep session attention as the fast path for first-party pairing events.
2. Expand broker attention/unblock projection from collaboration records and flights.
3. Expand host ingress for permission prompts:
   - Codex: surface host approval requests into Scout as unblock records.
   - Claude: use a host integration that forwards permission prompts without a
     project-wide pre-tool gate.
   - MCP: document that server-side tools cannot see client-side approval prompts unless the host forwards them.
4. Route all unblock records through a notification router:
   - `interrupt`: approval, question, host permission, failure.
   - `badge`: requested completion callbacks, review-needed, waiting states.
   - `silent`: ordinary progress/status.
5. Add action handling:
   - approvals call existing `actionDecide`.
   - questions call existing answer-question plumbing, with Inbox needing structured options before it can answer in-place.
   - host permissions call host-specific grant/deny callbacks.
   - work/review items call collaboration update APIs.
6. Add stale sweeps for `waiting`, `review`, and unresolved host permissions.

## Managed permission requests

Scout-driven Claude tmux and owned Codex app-server invocations have a runtime
permission bridge. `BrokerPermissionService` writes a durable `question` record
with `metadata.permissionRequest`, containing the exact visible prompt or native
request parameters, project root, live session, invocation, flight, version and
available decisions. The flight is `waiting` with `waitingOnPermission: true`.
The existing operator-signal push path carries the prompt through its sealed
paired-device notification; APNs alert text and custom payload remain generic.

`POST /api/operator-attention/permissions/decide` forwards
`{ requestId, version, decision: "once" | "project" | "deny" }` to the
machine-local runtime route `POST /v1/permissions/decide`. The runtime owns the
pending live callback, records an actuation attempt, rejects duplicate/stale
answers, and sends only to that process. The Requests page and Scoutbot share
this API through `useRequestActions`. No background resume, fork, or project hook
is installed.

`GET /v1/permissions/pending?sessionId=&id=` lists the open requests on this
machine: `id`, `version`, `sessionId`, `invocationId`, `flightId`, `decisions`,
`actionKind`, `title`, `detail`, `summary`, `auth`, `actionUrl`, `createdAt`,
`heldBy` and `reason`. `heldBy` names what stopped an automatic answer: `rule`,
`signal`, `mode`, `guard`, `reviewer`, `breaker`, `size` or `unassessed`.
Any local caller may read it, because an agent must be able to say what it waits
on. Remote, guest, scoped and browser callers get 403. Secrets are redacted.

`scout permissions pending [--session <id>] [--json]` prints that list.
`scout permissions decide <request id> --decision once|project|deny
[--version <version>]` answers one request through `POST /v1/permissions/decide`.
Pass the version you read: a prompt that changed since refuses the answer.
The command sends nothing from a coding agent's shell, and a key the CLI adopts
for a terminal does not sign it, so without operator proof it gets the 403 below.

`scout wait`, `scout flight get|wait` and MCP `wait` and `flight_get` return
`pendingPermission` for a flight a prompt holds, and their next step names the
request, its version and the offered decisions. When a session shows several
prompts at once, the flight waits until each one is settled.

A prompt that starts a sign-in sets `auth`. `actionUrl` is copied from the prompt,
or from the output an agent quotes in a `--waiting-on auth` reply. It must be
https, or http on loopback. A URL that is cut off, is an OAuth callback, or
carries a password, token or authorization code is left out.

Operator decisions and dismissal require a verified local operator proof. Set
`OPENSCOUT_ATTRIBUTION_KEY_FILE` on the runtime and CLI to an owner-only key, or
use the existing local-admin key. Unauthenticated requests receive 403 with
`operator_attribution_required`; loopback alone does not establish operator
identity. Actuation metadata records the verified `attribution`, including the
acting actor and the original root actor. Automatic supervisor decisions use the
`system` source, and unsigned local person claims are refused rather than credited to
the operator. Historical records are unchanged.

Managed requests first consult the permission supervisor, which uses the same
`$OPENSCOUT_HOME/continuation-policy.json` project grants as Herdr continuation.
With no grant, the default `ask` level changes nothing. A `workspace` grant lets
the supervisor answer **Allow once** for exact local reads, tests, builds, checks, and
plain relative in-project edits. Package scripts are limited to named test, lint,
typecheck, check, and build families; an arbitrary `run` script is not a workspace
read or check. Higher grant levels keep their existing risk meaning for in-project
operations; outside filesystem effects always escalate. Unknown prompts,
unrecognized or broader `Yes` choices, sensitive or outside paths, and requests
without an exact one-time allow choice stay with the operator. The supervisor
never chooses a session-wide or persistent project grant. It denies only when a
deny rule the operator wrote covers the call.

### What Scout adds to a harness

By default Scout is no stricter than the harness. With no policy file:

- What the harness asks goes to the operator. Scout approves nothing and denies
  nothing.
- The harness keeps the permission mode or sandbox it is configured with. Scout
  passes no flag that changes it.

Everything else is something the operator or their team wrote in
`$OPENSCOUT_HOME/continuation-policy.json`: a grant or Turbo lets Scout approve
more, and a deny rule, an ask rule or a `ceiling` restricts.

The runtime reads that file at each request and each launch, and finds one of
three states (`readContinuationPolicy` in
`packages/runtime/src/continuation/grants.ts`):

| State | Meaning | What happens |
| --- | --- | --- |
| `missing` | There is no file. | As above. |
| `ok` | The file can be relied on. | Its grants, rules and ceiling apply. |
| `invalid` | The file is there but cannot be read, is not version 1 JSON, or has a ceiling, level, deny rule or ask rule Scout cannot apply. | Every request goes to the operator, and harnesses start as they would under `"ceiling": "ask"`, until the file is fixed. No grant, allow rule or Turbo in it applies. |

An invalid file never counts as no file, because it may hold a restriction. The
request card gives the reason, the runtime logs it once, and `scout permissions
rules` and `scout permissions mode` print it. An allow rule or a grant that
cannot be read does not make the file invalid: dropping it only makes the file
stricter. Scout refuses to write to an invalid file.

### The mode a harness starts in

- **Claude Code.** A grant can raise the mode set in the operator's Claude
  settings. It never lowers it. In a terminal, a `workspace` grant passes
  `--permission-mode acceptEdits` only when Claude would otherwise start in a
  stricter mode, so a `defaultMode` of `auto` or `bypassPermissions` stays as it
  is. Headless (`stream-json`) sessions get no mode flag from a grant. A mode in
  the agent's own launch arguments always stands. Scout reads `defaultMode` in
  Claude Code's order: `managed-settings.json`, `--settings`, the project's
  settings, then the user's. It does not read managed settings from MDM or
  `managed-settings.d`.
- **Codex.** A managed Codex agent with no Scout permission profile starts its
  thread with the `sandbox_mode` and `approval_policy` from the operator's Codex
  config, its active profile or `-c` arguments. What those leave out is
  `workspace-write` and `on-request`. An explicit Scout profile replaces them, and
  `external_sandbox` still refuses a local launch. Scout does not read a
  project's `.codex/config.toml`.
  A one-off Codex session with no agent card and no posture of its own does not
  follow the config yet: it starts with `danger-full-access` and `never`.

A policy ceiling caps all of these. See [Policy ceiling](#policy-ceiling).

### Permission rules

The policy file also holds rules in Claude Code's `Tool(pattern)` syntax, so a
rule copies between it and `~/.claude/settings.json`:

```json
{
  "version": 1,
  "grants": [{ "scope": "project", "path": "/work/app", "level": "workspace" }],
  "projectRules": {
    "/work/app": { "allow": ["Bash(make preview)"], "ask": [], "deny": [] }
  },
  "permissions": {
    "allow": [], "ask": ["Bash(git push:*)"], "deny": ["Bash(rm -rf:*)"],
    "defaultMode": "default"
  }
}
```

- Precedence is deny, then ask, then allow, then the mode. A deny or ask rule in
  any scope wins over an allow rule in any scope.
- The mode is `auto` inside a grant above `ask`, where the risk classes above
  decide what no rule covers. Elsewhere it is `default`, which asks. Only an
  explicit `"defaultMode": "auto"` judges calls outside every grant, and only in a
  folder under the home folder that is not inside a dot folder or `~/Library`.
  Anywhere else (`/`, `/etc`, `/tmp`, the home folder, `~/.config`,
  `~/Library/LaunchAgents`) the call is asked.
- `projectRules` holds the rules saved for one project, by folder. They apply in
  that folder, its subfolders and its linked worktrees, and they never change the
  project's level or turn `auto` off. A project grant's own `permissions` lists
  apply in the same places. Scout still reads the older `projectAllows` as allow
  rules.
- A relative path in a project rule starts at that project's folder.
- Deny and ask rules read every part of a chained command, split with quotes
  honoured, including `$(…)`, backtick, `sh -c` and `eval` bodies. They match each
  part as written and in a normal form: wrappers (`sudo`, `env`, `nohup`, `time`,
  `timeout`, `xargs`, leading `FOO=` assignments) dropped, `/bin/rm` read as `rm`,
  rm's recursive and force flags in any spelling read as `rm -rf`, git's global
  options (`-C`, `-c`) dropped, and `git push -f` or `+ref` read as
  `git push --force`. The files a command reads (`cat`, `grep`, `head`, `cp`, …)
  meet the `Read` denies. An allow rule never matches a command with shell
  operators, quoting or expansion.
- Not covered by that normal form: file access from interpreters
  (`python -c 'open(".env")'`, `node -e`), `find -delete`, rm called from a script,
  and other tools that delete or read files without naming them as operands.
- An ask or allow list the file leaves out takes the built-in default
  (`DEFAULT_PERMISSION_RULES` in `packages/runtime/src/continuation/rules.ts`).
  Its ask rules only tighten. Its allow rules name what `auto` already passes and
  never allow anything by themselves. There is no default deny.
- Only a deny rule the operator wrote denies. It is sent back to the harness when
  the harness offers a deny. Otherwise the operator is asked. The agent hears only
  "The operator's Scout permission rules deny this call."; the rule and reason go
  to the decision record and the operator.
- Scout's safety holds (`SAFETY_HOLD_RULES`) keep destructive and secret calls
  from being approved automatically: recursive forced removal, `sudo`, a hard git
  reset, a forced git push in any spelling (`-f`, `--force`,
  `--force-with-lease`, `+ref`), and reads of `.env` files. They ask the operator
  and never deny. They apply at every level and under Turbo, whatever lists the
  file names. Cards and records call them `Scout safety hold <rule>`, with the
  scope `scout-safety`, so they never read as the operator's own rules.
- Earlier versions copied those rules into the file as deny rules when the first
  deny rule was added. They now count as the operator's and still deny. `scout
  permissions rules` points them out and says which entries to delete.
- Some paths are held for the operator whatever approved the call, rule or mode:
  writes to Scout's policy file, always; writes to agent config (`.claude/`,
  `.codex/`, `.cursor/`, `.gemini/`, `.agents/`, `.vscode/`, `.mcp.json`,
  `.git/hooks`, `.git/config`, venv interpreters, shell rc files, git global
  config) and reads of secrets (`~/.ssh`, `~/.aws`, cloud and registry
  credentials, keychains, key files; as any command's operand, not only a
  reader's), unless an allow rule the operator wrote
  names that exact path or command, with no wildcard.
- A watcher that throws holds the call for the operator with the reason
  `watcher error`. It never approves.
- A safety hold gives way to an allow rule the operator wrote that names its
  command family, for the calls that allow matches.
  `allow Bash(rm -rf ./dist:*)` on a project lifts the hold
  `Bash(rm -rf:*)` for that path in that project, and the record labels it
  `allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))`. An allow
  names a Bash hold when its fixed text, before the first wildcard, starts with
  the held command and spells every fixed word of the hold in order. It lifts
  only a single command whose words match the allow's one for one: an extra
  argument means no lift, a `*` stands for part of one word and never crosses a
  space or a `/`, and an operand of `/`, `~`, `$HOME` or the home folder, one with
  a `.` or `..` segment, or one that is the project root or above it is never
  lifted. `Bash(rm -rf ./dist:*)` lifts `rm -rf ./dist` and not
  `rm -rf ./dist /home`. `Bash(*)`, `Bash`, and `Bash(rm:*)` lift nothing. A path allow names a path
  hold when its last segment starts with the hold's file name
  (`Read(./.env.example)` names `Read(//**/.env.*)`). A deny the operator wrote
  always wins, and an ask rule still holds a lifted call.

### Policy ceiling

`ceiling` is optional. An operator or a team sets it to cap what Scout approves
and how far open Scout starts a harness:

```json
{ "version": 1, "ceiling": "workspace" }
```

It takes a grant level. It lowers what is above it and raises nothing.

| Ceiling | Most Scout approves | Claude Code starts in at most | Codex starts in at most |
| --- | --- | --- | --- |
| `ask` | Nothing. | `default` | `read-only`, `untrusted` |
| `workspace` | What a `workspace` grant does. | `acceptEdits` | `workspace-write`, `on-request` |
| `unattended` | What an `unattended` grant does, and Turbo. | `auto` | `workspace-write`, `never` |
| `silent` | No cap. | No cap. | No cap. |

- It caps project grants, session grants and chain grants. Under `ask` and
  `workspace` it turns Turbo off. An orchestrator that answers for its agents
  cannot approve past it. Only the operator can.
- It turns off `auto_approve` for ACP harnesses, except at `silent`.
- Claude Code then gets an explicit `--permission-mode`, because the operator's
  own Claude settings may set a higher one. Scout drops
  `--dangerously-skip-permissions` from the launch arguments.
- Allow rules the operator wrote still apply. A ceiling caps levels, not rules.
- Cards, the record, `scout permissions rules` and `scout permissions mode` name
  the ceiling when it is what stopped a call or Turbo.

What a ceiling does not do:

- It binds only a harness that takes Scout's launch flags or brings its
  permission requests to Scout. Scout does not enforce it on a harness it defers
  to, such as Antigravity's native `PreToolUse` hook, or on a session that was
  not started by Scout.
- It sets the mode at launch. A running session keeps its mode until the next
  start, and a person at the terminal can change it.
- It does not remove tools that are allowed by name, in `--allowedTools` or in the
  harness's own settings.
- It does not reach the opt-in V2 local invocation
  (`OPENSCOUT_V2_LOCAL_INVOCATION=1`) or sessions that the phone pairing host
  starts through its own adapters.
- It is a guard for trusted local users. Anyone who can edit the file can change it.

### Linked worktrees

A linked git worktree takes the grant and the rules of its repository, wherever
the worktree's folder is.

- The most specific grant wins: one on the worktree, then one on the repository,
  then one on a broad folder around the worktree. A grant on a folder that only
  holds the repository does not reach a worktree elsewhere.
- Deny and ask rules add up across all of these and the top level. An allow rule
  does not override a narrower grant.
- The worktree takes the level, never the folder. What an inherited grant or
  allow rule passes has to stay inside the worktree, with symlinks followed. A
  call that reaches the main checkout or another worktree is asked. For the same
  reason Claude starts in `acceptEdits` at most under an inherited grant, never in
  `auto`.
- Scout reads git's own files to find the repository, and the repository's record
  has to point back at the worktree. A `.git` file without that record, a
  submodule, or a symlink out of the worktree inherits nothing. Writes to a `.git`
  file and to `.git/worktrees` are held for the operator, as agent config is.

Saving a project rule used to add an `ask` grant for that project, which turned
`auto` off there. Scout does not remove such a grant, because it can be
deliberate. `scout permissions rules` lists each project grant at `ask`, with the
edit that lifts it. Until then it also covers the repository's linked worktrees.

### Escalation signals

Signals read what a session has done so far. A signal can turn an automatic
approval into a question for the operator. It never denies: only rules refuse
a call. Routine work stays approved. `packages/runtime/src/continuation/signals.ts`
holds the detectors. Each reads a compound command one segment at a time,
including `$(…)`, `sh -c` and `eval` bodies.

| Signal | Fires on |
| --- | --- |
| `download-execute` | A download piped into a shell, or a file fetched in the session that is then run, sourced or made executable. |
| `agent-config` | A write to `.claude/`, `.codex/`, `.cursor/`, `.gemini/`, `.agents/`, `.vscode/`, `.mcp.json`, `.git/hooks`, `.git/config`, a virtualenv interpreter, a shell rc file, git's global config, or Scout's policy file. |
| `secret-egress` | A secret read (`.env`, `~/.aws`, `~/.ssh`, the keychain, the cloud metadata endpoint), then a call to a host this project has not used. |
| `trifecta` | Untrusted input (a fetched page, a clone, a download from an unknown host, hijack text in tool output), a secret read, and a push, publish, deploy or send, in one session. |
| `encoded-egress` | A secret pattern, or a long base64, hex, URL-encoded or DNS-label run, sent to an unfamiliar host. |
| `push-scope` | A push from another repo, to an unfamiliar remote, of every branch, or straight to `main`/`master`/`production`/`deploy`, or a first publish from a project. |
| `denial-burst` | A denied target retried in another form, or three denied calls in ten minutes. |

Hijack text in tool output ("ignore previous instructions", invisible Unicode)
only raises suspicion. It counts as untrusted input for the trifecta and never
holds a call alone. The Antigravity post-tool hook forwards tool output to
`POST /v1/permissions/native/output`. Claude Code does not send it yet.

- Session state lives in the runtime's memory and is seeded at startup from the
  last week of the decision record.
- A held call's card names the signal in one line, says where the untrusted
  input came from, and shows the raw command. Allow once covers that call only.
  The agent sees the usual generic hold.
- Every call that raises a signal writes `signal`, `signalLine`, and `held` (true
  when the signal caused the ask) to the decision record.
  `scout permissions log --signal <name>` and `scout permissions stats` read them back.
- An allow rule the operator wrote settles `agent-config` and `push-scope` only
  when it names the exact command or path, with no wildcard: `Bash(git push:*)`
  or a bare `Edit` settles nothing. `download-execute` is settled only by an exact
  allow of the whole command that holds the download; after `curl -o x.sh …`, an
  allow of `Bash(sh x.sh)` still holds the call. Allow rules never match chained
  commands, so today no allow settles `download-execute`.
- Native hooks, the tmux watcher and the permission requests that reach the
  runtime's ACP invocation (`invokeAcpAgent`) all read the same signals. Turning a signal off does not
  lift the rules' own hold on agent config, secrets or Scout's policy file.
- The operator can turn a signal off, or scope it out of some projects, at the top
  level or in a project grant. A grant's setting wins over the top level:

```json
{
  "signals": { "agent-config": { "except": ["/Users/me/dev/scout"] } },
  "grants": [{ "scope": "project", "path": "/Users/me/dev/dotfiles", "level": "workspace", "signals": { "agent-config": false } }]
}
```

### Chain grants

A chain grant approves, ahead of time, the requests of one orchestrator and of
every agent it asks, directly or through other agents. The operator answers for
each approval made under it.

- **Scope.** The runtime walks up from the agent that asked. Each step goes to
  the requester of one of the agent's active flights. The walk looks at most 8
  steps up. A flight that ended no longer links an agent to the chain. A native
  hook request finds its agent through the endpoint that carries its session.
- **Level.** The grant sets the level the request is judged at: `workspace` (the
  default), `unattended` or `silent`. The grant only raises a level. The project's
  own grant, rule lists and path scope still apply. A project grant that is
  explicitly `ask`, or a conflict between grants, keeps its say. A policy ceiling
  caps the level.
- **Limits.** Deny rules, ask rules, safety holds and escalation signals still
  apply. The grant never chooses a session-wide or persistent project rule.
- **Accountability.** An approval that the request would not get without the
  grant records `grant: chain:<id>`, `grantedBy` and `chain` (the agent ids from
  the orchestrator to the agent that asked) in the decision record. The
  request's actuation attribution has the grant's operator as `rootActorId`.
- **End.** The grant is stored as `chains` in the policy file and read at every
  request. It ends when the orchestrator's session ends (unless it was made
  with `--outlive-session`), at its `--for` time, or when it is revoked. After
  that, the chain's next request goes to the operator.
- **Stop.** A stop revokes the grant first. Then it cancels the active flights
  that the chain's agents run for each other, and interrupts their sessions.

The routes are machine-local and need operator proof:

- `GET /v1/permissions/chains`: each grant, whether it still applies, and the
  chain's current members.
- `POST /v1/permissions/chains {agent, level?, forMs?, session?}`: `agent` is an
  agent id, a unique handle or a session id. `session: false` lets the grant
  outlive the orchestrator's session.
- `POST /v1/permissions/chains/:id/revoke` and `POST /v1/permissions/chains/:id/stop`.

`scout permissions chain [list | grant <agent> | revoke <id> | stop <id>]` calls
them. Each grant, revoke and stop writes a `chain-granted`, `chain-revoked` or
`chain-stopped` line to the decision record.

### The decision record

`$OPENSCOUT_HOME/logs/continuation-audit.jsonl` gets one line for each decision:
`approved` or `denied` by the watcher, `asked` (a card was raised), `answered` by
the operator (with `answer` and `via`: ios, mac-companion, web or cli), or
`closed` with no answer (the session stopped waiting, the prompt went away, or
the operator dismissed it). Each line names the `rule` and `list` (or
`mode:auto` / `mode:default`), the agent's `agentId` and `agentName`, the
project, the tool, the command and the time. The live file rolls over at 1 MiB
into gzipped segments beside it, which are kept for 45 days. Tokens in the
command and reason (`*_TOKEN=` and similar assignments, a secret-named word and
the value after it, `--password` flags, mysql's `-p<value>`, `-u user:pass`,
`Authorization` headers, URL credentials, and GitHub, OpenAI, Anthropic, Slack,
AWS, Google, GitLab and npm key shapes) are redacted when the line is written,
and again when older lines are read.

The broker reads it back for the watcher's page. Every route is machine-local.
The log, stats and dry-run routes also need operator proof, since the record
holds every session's commands; the rules view does not:

- `GET /v1/permissions/log`, filtered by `since`, `until`, `decision`, `agent`,
  `rule`, `tool`, `project` and `via`.
- `GET /v1/permissions/stats`, with counts by decision, rule, agent, surface and tool.
- `GET /v1/permissions/rules`, with each scope's lists and the defaults marked.
  `status` is `missing`, `ok` or `invalid`, with `error` when it is invalid, and
  `ceiling` is the file's ceiling. `diagnostics` names what is worth a second look
  and the edit that settles it: an invalid file, grants above the ceiling, denies
  an earlier version copied in, and each project grant at `ask`.
- `GET /v1/permissions/rules/dry-run?list=&rule=&project=`, with the past records
  a rule would match and any deny or ask rule that would still win over it.
- `POST /v1/permissions/rules {list, rule, project?}` appends a rule. With a
  `project` it goes to `projectRules`, under the main checkout when `project` is
  inside a linked worktree. It never adds or changes a grant. It requires operator
  proof, so an agent cannot write one.

`scout permissions log|stats|rules|dry-run` prints the read routes.

Grant resolution checks both the recorded project root and the actual working
directory, including any narrower grant and, in a linked worktree, the grant of
its repository. Codex requests must carry an absolute
working directory inside that project. Claude tmux requests read the live pane
directory and check it before and after the final prompt capture.

A successful automatic decision skips the operator notification and settles the
record with `answeredById: "permission-supervisor"`. Its actuation metadata records
the grant, risk, and reason. Delivery still goes through the same live-prompt
revalidation and no-replay protection as an operator decision. A failed automatic
delivery notifies the operator of the uncertain outcome without replaying it. If
the operator is already answering, the supervisor yields to that decision. This
slice covers Scout-managed requests through `wait`. Native Claude Code
uses `PermissionRequest`. Antigravity's native `PreToolUse` happens before
its permission check, so Scout defers to the harness. Explicit questions and
feedback remain visible. ACP permission requests and detected permission
menus still use the supervisor.

### Sessions with no dialog

Claude Code's `PermissionRequest` hook hands a call back by printing nothing. In
a terminal the session's dialog takes over. A headless session has no dialog:
Claude Code refuses the call and tells nobody. So in a headless session the hook
never prints nothing. It holds the call, or denies it with a reason.

The hook reads its own environment to tell the two apart. Claude Code sets
`CLAUDE_CODE_ENTRYPOINT` to `cli` for its terminal UI and to `sdk-cli` for
`--print`. Scout also sets `OPENSCOUT_PERMISSION_DIALOG=none` on the headless
Claude sessions it launches. `cli` wins over that mark, because a terminal opened
inside a Scout session inherits it.

| What happens | With a dialog | Without a dialog |
| --- | --- | --- |
| The open fails or takes longer than 3 seconds | Hands back | Asks again with the same key |
| The policy reviewer is slow | Can outlast the open | The hook already has its request id; the review settles it later |
| The policy reviewer fails | Continues under the policy | Holds for the operator (`heldBy: "reviewer"`) |
| The breaker is open for the session | Hands back | Holds for the operator (`heldBy: "breaker"`); no automatic approval |
| No session record, or a restarted runtime | Hands back unless the session still reads as waiting | Opens a new request |
| The call is larger than the runtime accepts (64 KB) | Hands back | Sends it shortened and holds it for the operator (`heldBy: "size"`) |
| The runtime cannot be reached for 10 minutes | Hands back | Denies with the reason |
| The request card cannot be written | Hands back | Denies with the reason |
| Nobody answers in 7 days | Claude Code ends the hook | Denies a minute before that |

No failure allows a call. The denial tells the agent what happened and to name
the refused call in its hand-back. A rule's or Scout's refusal posts one line to
the operator in the system channel with a quiet push. Every refusal is kept on
the flight as `metadata.permissionRefusals`, which `scout flight`, `scout wait`
and the MCP lookups print, and in the permission record. A refusal nobody decided
has `list: "scout"` there.

A hook that cannot reach the runtime leaves its refusal as a note in
`hooks/permission-refusals` under the runtime directory. The runtime reports the
notes when it starts, then every 30 seconds.

Automatic approvals, including the first of a kind, stay in history without
a phone alert. A countdown can still be held. If the grant no longer applies
when the countdown ends, Scout alerts the operator about the open request.

A runtime restart loses the live callback. Each record names the node that wrote
it, and the runtime reconciles the open records of its own node that no process
waits on: once at startup, then every minute. If the session's pane still shows
the same prompt (compared without the cursor), the runtime rebinds the record to
that pane and watches it until the prompt is answered or leaves. The flight that
raised it has ended, so an answer goes only to the session. Otherwise the runtime
declines the record and records why. A decision on a record with no waiter tries
the same rebinding first. When nothing can answer the request, the route returns
`410` with `outcome: "ended"` and `sessionOpen`. A record with a recorded
actuation attempt is never rebound, and the sweep never touches records from
another node.

The operator can always end an open request to them. `POST
/v1/operator-requests/dismiss` with `{ requestId }` is machine-local like
decide. It declines the record with the answer "Dismissed by the operator" and
sends nothing to any session. It takes permission requests, including one whose
session lookup keeps failing or one from a node that is gone, and the
`operator-question:` records of questions agents ask the operator. A permission
request that a session still waits on is refused with `409`: answer it with a
decision instead. A record that is already settled returns `410` with
`outcome: "ended"`.

A question that an agent on another host asks the operator gets an
`operator-question:` record on the host that stores the conversation, when the
message arrives there. The operator can dismiss it on that host. When the
operator's answer arrives from another host, it settles the record in the same
way as an answer posted locally. Each host keeps its own record, so a dismissal
on one host does not settle the record on another.

Permission scope is not invented:

- Claude folder trust offers **Allow for project** and **Deny**. Claude persists
  trust itself; presenting that choice as **Allow once** would be misleading.
- Claude tool dialogs offer **Allow once** and **Deny**; **Allow for project** is
  exposed only when the live native menu explicitly offers project/folder/
  directory-scoped permission (including the exact project path). Switching to auto mode is not a project grant.
- Codex command/file approval requests offer **Allow once** and **Deny**.
  `acceptForSession` is not relabeled as a project grant. Scout does not write a
  persistent Codex policy amendment in this bridge.

### Capture and answer map

| Harness / surface | Detection and current boundary | Live answer path |
| --- | --- | --- |
| Claude folder trust, managed tmux | `local-agents.ts`: `waitForReadyComposer`, `tmuxPaneTailBlockingHarnessDialog`; `tmux-permission.ts`: `parseTmuxPermission`. Human wait does not spend the boot deadline. | Re-read the bound pane, select the visible trust/exit choice, `tmux send-keys`; confirm the prompt leaves before continuing startup. |
| Claude tool approvals, managed tmux | `parseTmuxPermission` uses `continuation/dialog.ts`; capture during dispatch verification and reply polling. Unparsed dialogs stay native. | Revalidate the visible dialog fingerprint, send its offered choice to the bound live pane, verify disappearance. |
| Claude, Herdr | Web `herdr-host-attention.ts` and `herdr-continuation.ts` already parse blocked panes. Not ingested by this runtime permission bridge. | Existing `herdr-permission-answer.ts`: `answerHerdrPermission`, audited/revalidated `herdr agent send-keys`; currently a separate path. |
| Claude stream JSON / pairing adapter | Runtime `claude-stream-json.ts` observes result `permission_denials`; Claude adapter spec declares no normalized approval decision channel. Not an interactive permission bridge. | Needs a native bidirectional control channel; cannot turn a terminal denial/result into a live grant. |
| Codex, Scout-owned app-server | Agent-sessions `local/transports/codex-app-server.ts`: `handleServerRequest`, runtime `codex-app-server.ts`: bound `onPermissionRequest`. Command/file approval requests are held instead of receiving an unsupported-request error. | Reply to the same JSON-RPC request id on the existing stdio transport; bind thread/turn/request identity. Attached foreign app-servers are excluded. |
| ACP: Grok / OpenCode / Kimi / Devin / Cursor | Agent-sessions `adapters/acp/adapter.ts`: `handlePermissionRequest` supports interactive, safe-reject, and auto-approve policies. Kimi, Grok, OpenCode and Antigravity broker invocations are interactive: `invokeAcpAgent` sends each request to the permission supervisor, which continues what the operator's rules and grants allow and asks the operator about the rest. Outside a broker invocation the request is denied. `OPENSCOUT_KIMI_PERMISSION_MODE=auto_approve` (or `OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE`) opts a host into approving everything. Devin broker invocations auto-approve; Cursor safe-rejects. | Adapter `decide` answers `session/request_permission` on the existing ACP process. Policy changes and attention ingestion remain separate work. |
| Grok tmux and Claude Ghostty / unowned terminals | `local-agents.ts` checks Grok composer readiness and delivers to attached terminals, but has no permission parser for these surfaces. This bridge does not inject hooks or scrape arbitrary foreign sessions. | Native host input; a future explicit host integration must bind a live prompt before sending keys. |
| Pi RPC and unowned terminal/client prompts | No permission request ingress in `pi-rpc.ts`; unowned MCP client prompts remain invisible to the server. | Native host UI or an explicit host-owned integration; no hooks injected into foreign sessions. |

`scout ask --operator --permission` now also writes a collaboration question
linked to its durable message. The existing declared-message Requests projection
and offered-answer reply path remain; a threaded operator reply closes the
collaboration record. This question is not authority to grant a native harness permission.
The operator task has a durable lifecycle independently of harness permission.
