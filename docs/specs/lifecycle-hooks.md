# Lifecycle hooks

Status: The local hook installer, adapters and spool ship in
`packages/runtime/src/lifecycle/`. “Current behavior” records the pre-change
baseline at `e22da43d`, not the current implementation.

The philosophy behind it, for local and cloud agents, is in
[../lifecycle.md](../lifecycle.md).

Scout installs one hook script into every lifecycle point of every harness it
supports, once. From there, three layers:

- **Adapters**, one per harness. Each turns that harness's hook input into one
  common event. Anything special about a harness is handled in its adapter.
- **Moments**, one Scout function per lifecycle moment (`turnEnd`, `compact`,
  `subagentEnd` and so on). Each is the same for every harness.
- **One dispatcher**, `onLifecycle(event)`, which every hook reaches and which
  calls the function for the event's moment.

To change what Scout does at a moment, change that moment's function. Nobody
edits Claude Code's settings, Codex's config or Antigravity's `hooks.json`
again.

The first behavior this enables: when a turn ends with a long reply that asks
the operator to decide something, Scout builds a visual proposal from it. The
link reaches the operator where they are reading: a card in the Home feed for
every harness, and one line at the end of the reply where the harness allows
it. That behavior is the worked example at the end of this spec.

## Current behavior

**Harness hooks** (`packages/runtime/src/harness-hooks.ts`)

- `scout hooks apply`, `scout hooks remove` and `scout hooks status` manage
  Scout's entries in harness settings. The runtime is the only writer. Remove
  takes out exactly Scout's entries and leaves other hooks unchanged.
- Claude Code: one `PermissionRequest` entry in `~/.claude/settings.json`,
  running `openscout-claude-permission-request.sh`, with a timeout of seven
  days (`timeout: 604800`). The hook holds the request open until the operator
  decides, the dialog is answered in the session, or the timeout ends. The
  decision reaches the hook as soon as the operator makes it. If the runtime
  restarts, the hook reconnects and opens the request again, but only while
  the session still waits on the dialog. An entry without this timeout reads
  as stale until `scout hooks apply` runs again. No other Claude Code hook
  point is tapped.
- Antigravity: one entry named `openscout` in `~/.gemini/config/hooks.json`,
  covering `PreToolUse` (300 s timeout), `PostToolUse` (10 s) and `Stop`
  (10 s), with the matcher
  `ask_question|run_command|write_file|edit_file|read_file`.
- Each wrapper is one line: `exec <scout> permission-hook <claude|antigravity>`.
  It reads the hook's JSON on stdin
  (`packages/cli/src/cli/commands/permission-hook.ts`). Its job is permission
  and attention, not general lifecycle.
- Codex has no Scout hook.

**Sessions Scout launched versus native sessions**

- For a session Scout launched, the broker already sees each turn end: the
  flight completes with the reply.
- For a session the operator started directly in a harness, Scout sees only
  what its hooks and session tracking report.

**Nearby mechanisms, unchanged by this spec**

- Task callbacks (`scout ask --callback`): a sandboxed module that runs once
  when one task ends.
- CLI extensions (`docs/extensions.md`): trusted native artifacts that add
  `scout <verb>`.

## Goals

1. Map the lifecycle of Claude Code, Codex and Antigravity onto one set of
   Scout lifecycle points.
2. Install a hook on every point each harness offers, all at once, with
   `scout hooks apply`, even where Scout does nothing at that point yet.
   Install and uninstall are clean and exact.
3. Give each lifecycle moment one Scout function, shared by every harness.
   Changing behavior at a moment means changing that function.
4. Keep everything harness-specific in that harness's adapter.
5. Never slow down or break a harness turn because of Scout.
6. Keep continuity: when Scout makes something from a turn, its link appears
   in the conversation the operator is reading, not only somewhere else.

## Exclusions

- Changing how permission prompts are answered. `PermissionRequest` keeps its
  current wrapper and path. Folding it into this design is an open question.
- Operator-written handler files. Behavior lives in Scout's code. Handler
  files are an open question for later.
- Forwarding lifecycle events to other mesh nodes. They stay on the node where
  the harness runs.

## Lifecycle map

| Scout point | Claude Code | Codex | Antigravity | Scout-launched session |
|---|---|---|---|---|
| `sessionStart` | `SessionStart` | To verify | None | Broker: session launched |
| `promptSubmit` | `UserPromptSubmit` | To verify | None | Broker: ask delivered |
| `toolBefore` | `PreToolUse` | To verify | `PreToolUse`, through the existing permission entry | Harness hook |
| `toolAfter` | `PostToolUse` | To verify | `PostToolUse` | Harness hook |
| `toolFailed` | `PostToolUseFailure` | None | None | Harness hook |
| `turnEnd` | `Stop` | Turn-complete notification, to verify | `Stop` | Broker: flight completed |
| `turnFailed` | `StopFailure` | None | None | Harness hook |
| `subagentStart` | `SubagentStart` | None | None | Harness hook |
| `subagentEnd` | `SubagentStop` | None | None | Harness hook |
| `compact` | `PreCompact` | None | None | Harness hook |
| `compactAfter` | `PostCompact` | None | None | Harness hook |
| `sessionEnd` | `SessionEnd` | To verify | None | Broker: session ended |

A point a harness does not offer stays empty for that harness. That moment's
function simply never runs for that harness.

Antigravity treats a `PreToolUse` hook that returns no decision as a denial,
and expects JSON back on every point. So the silent wrapper is never installed
for Antigravity. Scout's existing `openscout` permission entry already runs on
`PreToolUse`, `PostToolUse` and `Stop` and answers each one. That entry is
Antigravity's lifecycle spoke: it also posts the raw input to
`/v1/lifecycle/raw`. The post never holds up the answer, and after answering
the hook waits at most 300 ms for it before it exits. A failed or slow post
changes nothing Antigravity sees. Antigravity's points show as "through the
permission entry" in `scout hooks status`. Each adapter states, for each point,
whether a silent hook is safe there, and `scout hooks apply` refuses to install
the wrapper where it is not.

## Design

### One hook script, one command

Every installed hook runs the same wrapper, `openscout-lifecycle.sh`, with
the harness and the hook point as arguments, and `reply` as a third argument
on a reply point (see "One line back into the reply").

The wrapper must cost almost nothing, because `PreToolUse` and `PostToolUse`
fire on every tool call, and every hook is installed even while its moment is
a no-op. So the wrapper does not start the Scout CLI, and on every point but a
reply point it does not wait for the broker:

```sh
#!/bin/sh
# Scout lifecycle hook. `scout hooks remove` takes it out.
input=$(cat)
post() {
  printf '%s' "$input" | curl -sf -m 1 --unix-socket "<broker socket>" \
    -H 'content-type: application/json' --data-binary @- \
    "http://scout/v1/lifecycle/raw?harness=$1&point=$2"
}
if [ "$3" = "reply" ]; then
  post "$1" "$2"
else
  post "$1" "$2" >/dev/null 2>&1 &
fi
exit 0
```

- On an ordinary point it starts the post in the background and exits 0 at
  once. The harness never waits on Scout.
- It posts the raw input. The broker runs the harness's adapter, so adapters
  live in one process and change without reinstalling anything.
- On an ordinary point it prints nothing. On a reply point it prints only what
  the broker returns, which is empty unless a behavior added a line.
- If the broker is down, slow, or answers with an error, the event goes to the
  spool (see "The spool") instead of being lost.
- `scout hooks apply` writes the broker's socket path and the spool path into
  the wrapper. If either changes, `scout hooks status` reports the wrapper as
  stale.
- The wrapper never changes when Scout's behavior changes. Only adapters and
  moment functions change, so `scout hooks apply` is needed again only when a
  harness adds a hook point or changes its format.

Hook version 2 (the code in `lifecycle/wrapper.ts` is the reference; the sketch
above shows the shape) adds three headers to the post and the spool:

- `x-openscout-hook`: the script's version. The broker records it on each
  event, so it can accept older scripts after the format changes.
- `x-openscout-pid`: `$PPID`, the harness process that ran the hook. The broker
  looks up that process's start time once, on `sessionStart`, so a reused pid
  is never mistaken for the session. The hook does not run `ps` itself.
- `x-openscout-agent`: only in sessions Scout launched (`OPENSCOUT_MANAGED_AGENT`
  is set), the Scout agent that owns the session. Events then name their agent
  without the broker inferring it.

When the broker starts it rewrites an installed wrapper that differs from the
current one. The wrapper is Scout's own file; harness settings are not touched,
so new hook points still need `scout hooks apply`.

### The spool

Before it posts, the wrapper names the event `<epoch seconds>.<hook pid>` and
sends that id as `x-openscout-event`. When the post fails (the broker is down,
answers with an error, or takes more than 5 seconds), the wrapper writes the
event to `<runtime>/hooks/spool/<id>.<harness>.<hook point>.json`:

- The file holds one header line, `v=<version> pid=<harness pid> agent=<Scout
  agent>`, then the raw input. The wrapper builds no JSON.
- One file per event, staged under `.part` and renamed, so a reader never sees
  a partial event and concurrent hooks never interleave.
- The spool holds raw prompts and tool output, so the wrapper runs with
  `umask 077`: files are 0600 and the folder 0700. The broker also sets 0700 on
  a folder an older hook made.
- The wrapper measures the event before it writes anything, and skips the
  spool for an event over 64 KB (counted in bytes) and when the folder already
  holds 2,000 files, staging files included. About 128 MB at most; concurrent
  hooks can pass the count by a few. A failed write removes its staging file,
  and the broker removes staging files older than 5 minutes, left by a hook
  that died.
- The broker replays the spool on start and every 30 seconds, ordered by the
  id's second, then its pid. A replayed event keeps the time it happened as
  `at` and is marked `replayed: true`. Its pid and agent come back from the
  header; the pid is not looked up, because it may now be another process.
- The broker takes each hook id once, when it has read the event: a post that
  reached the broker but timed out, and its spooled copy, are recorded once,
  and a post whose body was cut off leaves the id for its spooled copy.
- A file is removed after its event is dispatched. A file that cannot be read
  stays for the next sweep. Events older than 24 hours are dropped unread.
- A harness turn is Scout's only from the recorded start of one of the
  session's flights until 10 seconds after its recorded end. The harness
  reports the same turn moments after the broker does, and a session runs one
  turn at a time, so a turn that ends that soon after a flight is the flight's. The broker keeps the last 16 flights per session for
  24 hours, so a replayed turn is matched to the flight it happened under.

Known limits:

- The broker remembers hook ids in memory (the last 10,000). If the broker
  took a live event, its reply was lost, and the broker restarted before the
  next sweep, the spooled copy is recorded again. Delivery is at least once.
- The wrapper still reads the harness input into memory before it backgrounds
  the work, as version 1 did.

### Install and uninstall

- `scout hooks apply` installs the wrapper on every hook point in the
  lifecycle map, for every harness it finds, in one run. Every moment starts
  as a no-op, so installing everything changes nothing a harness does.
- Apply is idempotent. Running it twice leaves each settings file as one run
  did.
- `scout hooks apply --dry-run` prints the exact change to each settings file
  and writes nothing.
- `scout hooks remove` takes out every Scout entry and the wrapper script. It
  leaves every other hook, and the rest of each settings file, byte-for-byte
  unchanged. This uses the existing exact-removal logic in
  `harness-hooks.ts`.
- `scout hooks status` lists every harness and hook point: applied, absent or
  stale, and the time of the last event received.
- The existing `PermissionRequest` entry stays separate and is unaffected by
  apply and remove of lifecycle hooks.

### One line back into the reply

When a behavior makes something from a turn, such as a proposal page, the
operator should find its link in the conversation they are reading. Scout does
this in two ways, and neither rewrites what the agent wrote.

- **Feed card, every harness.** The behavior posts a card to the Home feed with
  the link. The card names the session and task it came from and opens them.
  This needs nothing from the harness.
- **One line in the reply, where the harness allows it.** `turnEnd` is a reply
  point for a harness whose adapter says so. On a reply point the wrapper waits
  up to 1 second for the broker's answer and prints it.

For a reply point:

- A behavior calls `say(line)` to add one line. The broker answers when every
  behavior has returned or after 500 ms, whichever comes first. A behavior that
  has slow work, such as building the page, calls `say` first and keeps working
  after the answer is sent.
- With no lines, the broker answers with an empty body, and the turn ends as it
  would without Scout.
- The adapter turns the lines into the harness's own output. For Claude Code,
  that is a `Stop` result of `{"decision": "block", "reason": "End your reply
  with this line: …"}`, which makes Claude continue and write the line. The
  adapter returns nothing when the hook input has `stop_hook_active: true`, so a
  turn is never held twice.
- For a session Scout launched, the `scout` adapter posts the line as a message
  in the task's thread, right after the reply.
- A harness with no way to continue a turn has no reply point. Its operator gets
  the feed card only.

The link must work by the time the operator clicks it, so the behavior reserves
the page's URL before calling `say`, and the page shows "Building" until it is
ready.

### The lifecycle event

```ts
type LifecycleEvent = {
  id: string;            // lce-<time36>-<rand>
  point: LifecyclePoint; // "sessionStart" | "promptSubmit" | ... | "sessionEnd"
  at: number;            // epoch ms
  harness: "claude" | "codex" | "antigravity" | "scout";
  nodeId: string;
  sessionId: string;     // Scout session id when known, else the harness's
  taskId?: string;       // work item id, when the turn belongs to a task
  flightId?: string;
  project?: string;      // project root
  payload: Record<string, unknown>;
};
```

Payload by point:

| Point | Payload |
|---|---|
| `sessionStart` | `cwd`, `source` (startup, resume) |
| `promptSubmit` | `text` (first 2,000 characters) |
| `toolBefore` | `tool`, `input` (first 2,000 characters) |
| `toolAfter` | `tool`, `ok` |
| `turnEnd` | `reply` (first 20,000 characters), `truncated`, `scope` |
| `subagentEnd` | `reply` (first 2,000 characters) |
| `compact` | `trigger` |
| `sessionEnd` | `reason` |

- `scope` uses the classifier Scout's feed already has
  (`classifyResultScope`): characters, words, headings, tables, read minutes,
  and a kind from `micro` to `document`.
- For a session Scout launched, `turnEnd` comes from the broker's flight
  completion, with `harness: "scout"`. The broker drops the same turn from the
  harness hook. The key is the session id plus the reply message id.

### Code layout

```text
packages/runtime/src/lifecycle/
  adapters/
    claude.ts        Claude Code hook input -> LifecycleEvent
    codex.ts         Codex notification -> LifecycleEvent
    antigravity.ts   Antigravity hook input -> LifecycleEvent
    scout.ts         broker-launched sessions -> LifecycleEvent
  moments.ts         one function per moment, shared by every harness
  index.ts           onLifecycle: the one dispatcher
```

### Adapters: one per harness

```ts
type LifecycleAdapter = {
  harness: "claude" | "codex" | "antigravity" | "scout";
  /** Which of the harness's hook points map to which moment. */
  points: Partial<Record<LifecyclePoint, string>>;
  /** The harness's raw hook input, as a common event; null to ignore it. */
  toEvent(point: LifecyclePoint, input: unknown): LifecycleEvent | null;
  /** Points where the harness lets a hook add to the reply. */
  replyPoints?: LifecyclePoint[];
  /** Lines from behaviors, as the harness's hook output; null for none. */
  toReply?(lines: string[], input: unknown): string | null;
};
```

- Everything harness-specific lives here: field names, matchers, how a session
  id or reply text is found, which tools count, and quirks. For example,
  Antigravity's adapter applies its tool matcher, and Codex's adapter reads the
  reply from its turn-complete notification.
- An adapter returns `null` for input it should ignore, such as an Antigravity
  `PostToolUse` for a tool outside its matcher.
- `scout hooks apply` reads each adapter's `points` to know which hook points
  to install.
- Adding a harness means adding one adapter. The moments do not change.

### Moments: one function each, shared by every harness

```ts
export const moments: Record<LifecyclePoint, Moment> = {
  sessionStart: async (event, scout) => {},
  promptSubmit: async (event, scout) => {},
  toolBefore:   async (event, scout) => {},
  toolAfter:    async (event, scout) => {},
  turnEnd:      async (event, scout) => {
    await run(event, scout, [presentDecisions]);
  },
  subagentEnd:  async (event, scout) => {},
  compact:      async (event, scout) => {},
  sessionEnd:   async (event, scout) => {},
};
```

- There is one function per moment, never one per harness. `turnEnd` is the
  same code whether the turn ended in Claude Code, Codex, Antigravity or a
  session Scout launched.
- A moment's function is a list of small named behaviors, run by `run`. `run`
  catches and records an error in one behavior, and the next one still runs.
- A moment never checks which harness sent the event. A difference between
  harnesses belongs in an adapter. When a moment genuinely needs to know, it
  reads `event.harness`, and the spec for that behavior says why.
- `scout` is the broker's own services: posting to the feed, notifying the
  operator, reading a task and, once it exists, building a proposal page.

### The dispatcher

```ts
export async function onLifecycle(event: LifecycleEvent, scout: Scout): Promise<void> {
  record(event);
  await moments[event.point](event, scout);
}
```

- Every hook from every harness, and every broker-launched event, reaches
  `onLifecycle`. There is no other entry point.
- On an ordinary point, `onLifecycle` runs after the broker has answered the
  hook, so it can never delay a harness turn. On a reply point, the broker
  answers after at most 500 ms, whatever the behaviors are still doing.

### Visibility

- The broker keeps the last 1,000 lifecycle events in memory, with the
  behaviors each one ran and their outcomes. `scout lifecycle tail` shows them.
- A behavior that fails is recorded with its error. The broker's log gets one
  line per failure.

## Worked example: present decisions

```ts
async function presentDecisions(event: LifecycleEvent, scout: Scout, say: Say) {
  const { reply, scope } = event.payload;
  if (scope.kind !== "document" || !asksToDecide(reply)) return;
  const page = scout.reservePage({ taskId: event.taskId });
  say(`Proposal: ${page.url}`);
  await scout.feed.post({ format: "proposal", url: page.url, event });
  await page.build({ markdown: reply });
}
```

Adding it is one entry in `turnEnd`'s list. It then runs for Claude Code,
Antigravity, Codex and sessions Scout launched alike, because each adapter
already delivers the reply in the same field. In Claude Code the operator sees
the link as the reply's last line. Everywhere, the feed has the card.

`asksToDecide` and `scout.present` belong to the proposal page feature, which
has its own spec. The point here is where the trigger lives: in one moment's
function, the same for every harness.

## Error handling

Rule: every error is reported, then swallowed. Nothing in this design can block,
fail or delay a harness turn. This holds at every layer.

**The wrapper**

- It always exits 0. It never exits 2, which Claude Code reads as "block this
  tool call" on `PreToolUse`.
- It writes nothing to stderr, and nothing to stdout except on a reply point.
  Claude Code parses a hook's stdout as JSON, so stray output could change the
  turn.
- It uses no `set -e`. A missing `curl`, a missing socket or a bad path still
  ends in `exit 0`.
- On a reply point it prints only the broker's body, and only when the post
  succeeds (`curl -f`). An error page is never printed.

**The broker route**

- `POST /v1/lifecycle/raw` answers at once on an ordinary point, with 204,
  before any adapter or moment runs. It answers 204 even when the input cannot
  be read.
- On a reply point it answers within 500 ms, with lines or an empty body. Any
  error on the way, in the adapter, a behavior or `toReply`, gives an empty
  body.

**Adapters, the dispatcher and moments**

- `onLifecycle` wraps the adapter, the moment and each behavior in its own
  `try`/`catch`. An error in one never reaches the layer above.
- Each behavior has a time limit of 10 seconds. A behavior past its limit is
  recorded as timed out, and the moment moves on.
- A rejected promise counts as an error. No promise from a moment is left
  unhandled.
- Nothing in this module may throw into the broker. A bug here must never
  restart or slow the broker.

**How errors are reported**

- Each caught error is attached to its event in the buffer, with the layer
  (`adapter`, `moment`, `behavior:<name>` or `reply`), the message and the
  time. `scout lifecycle tail` shows it.
- `scout hooks status` shows the number of errors per harness, point and
  behavior since the broker started, and the last error of each.
- The broker log gets one line per error, at most one line per behavior per
  minute, with a count of the lines it held back.
- An error the broker never sees, such as the broker being down, cannot be
  counted. `scout hooks status` shows the last event received per point, so
  the gap is visible.

## Failure behavior

| Failure | Behavior | Recovery |
|---|---|---|
| Broker down or slow | The hook exits 0 and the event is lost. | `scout hooks status` shows the last event received per point, so a gap is visible. |
| Broker slow on a reply point | The wrapper gives up after 1 second and prints nothing. The turn ends normally, without the line. | None. The event is lost, so no feed card either. |
| A behavior throws | The error is recorded. The next behavior in the moment's list still runs. The harness is unaffected. | Fix the behavior in Scout. |
| An adapter cannot read an input | The adapter returns `null`, and the input is counted as unreadable. | `scout hooks status` shows the count per harness. Fix the adapter. |
| A harness changes its hook format | `scout hooks status` reports `stale`. | `scout hooks apply`. |
| A harness lacks a point | That point's function never runs for that harness. | None needed. |

## Acceptance checks

1. One `scout hooks apply` installs the wrapper on every point in the
   lifecycle map for every harness found. After it, a Claude Code session
   started outside Scout produces `sessionStart`, `promptSubmit`, `toolBefore`,
   `toolAfter` and `turnEnd` in `scout lifecycle tail`.
2. With every moment a no-op, the wrapper adds less than 10 ms to a hook, as
   measured from the harness's side over 100 `PreToolUse` calls.
3. With the broker stopped, a Claude Code turn completes normally and is not
   slower.
4. Running `scout hooks apply` twice leaves each settings file as one run did.
   `--dry-run` writes nothing.
5. A turn in a session Scout launched produces one `turnEnd`, not two.
6. A behavior added to `turnEnd` runs for Claude Code, Antigravity and
   Scout-launched sessions without any change to their settings files.
7. A behavior that throws does not stop the next behavior in the list, and the
   harness turn is not delayed.
8. Every installed hook, for every harness and point, reaches `onLifecycle`.
   No other entry point exists.
9. No code in `moments.ts` branches on harness without a stated reason. A
   change in how a harness reports something touches only its adapter.
10. `scout hooks remove` removes every Scout entry and the wrapper script, and
    leaves non-Scout hooks in each settings file byte-for-byte unchanged.
    Apply followed by remove restores each settings file exactly.
11. Errors are swallowed at every layer. With an adapter that throws, a
    behavior that throws, a behavior that never settles and a broker that
    returns 500, a Claude Code turn completes normally. The wrapper exits 0
    with empty stdout and stderr in each case, and each error shows in
    `scout lifecycle tail` and in `scout hooks status`.
12. A Claude Code turn whose `turnEnd` behavior calls `say` ends with that line
    in the reply, written once. A turn where no behavior calls `say` ends
    exactly as it would without Scout.
13. The same turn in Antigravity or Codex, and in a session Scout launched,
    puts the link in the Home feed. In a session Scout launched, it is also a
    message in the task's thread.

## Implementation steps

Each step can ship on its own.

1. All the plumbing, with every moment a no-op:
   - the lifecycle module, `onLifecycle` and empty moments;
   - `POST /v1/lifecycle/raw`, the event buffer and `scout lifecycle tail`;
   - the wrapper, and `scout hooks apply`, `remove`, `status` and
     `--dry-run` for every point of every harness in the map;
   - the Claude Code, Antigravity and `scout` adapters.
   After this step every hook is in place, and nothing a harness does has
   changed.
2. Reply points and `say`, with the Claude Code and `scout` adapters'
   `toReply`, and the proposal feed card.
3. The first behavior, `presentDecisions`, once the proposal page exists.
   From here on, new behavior is a change to a moment, never to hooks.
4. The Codex adapter and its hook points, after its hook surface is confirmed.

## Open questions

1. **Codex.** Which lifecycle points does the installed Codex version offer,
   and does its turn-complete notification carry the reply text? This needs
   checking against the Codex version on each node.
2. **Permissions.** Should `PermissionRequest` become a lifecycle point with a
   function that can answer, so permission handling lives in the same module?
   That point blocks the harness, so it needs its own time limit and rules.
3. **Reply points beyond Claude Code.** Can an Antigravity `Stop` hook, or any
   Codex hook, make the agent continue a turn? If so, its adapter gets a reply
   point. Until then, those harnesses get the feed card only.
4. **Lost events.** While the broker is down, events are lost. If that turns
   out to matter, the wrapper could write failed posts to a local spool for
   the broker to replay. Version 1 does without it.
5. **Operator behaviors.** Should the operator be able to add a behavior
   without changing Scout, for example as a sandboxed file run in the
   task-callback engine? Version 1 keeps behavior in Scout's code.
6. **Privacy.** `turnEnd` carries up to 20,000 characters of reply text into
   the broker's memory buffer. That is acceptable on the operator's own node.
   Review it before events leave the node.
