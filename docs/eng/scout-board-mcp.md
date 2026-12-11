# Scout board over MCP

Status: slices 1 to 3 are built on the `scout-board-mcp` branch. They are not merged.
The section "What is built" lists what the branch does and where it differs
from the proposal below.

An agent can open Scout's own board in its chat, read it as data, and take,
renew and release work under a lease. The board is the one the runtime already
serves at `/v1/boards`. No part of it depends on `@vercel/board`.

## What is built

- A board card carries `claim`: the holder, the holder's name, the lease
  generation, the expiry time and `active` or `expired`.
- `scout_board_read` returns a board, its cards and the list of boards.
- `scout_task_claim`, `scout_task_renew` and `scout_task_release` take, keep
  and give back a work item under a lease. A refused call is a tool error. Its
  text carries the conflict code, the holder, `retryAfterMs` and the hint.
- `ui://scout/board.html` opens on `scout_board_read` and refreshes through
  `scout_board_snapshot`. The page is read-only.
- The four tools form the `tasks` profile group. Every generated plugin loads
  it, so `/board` reads Scout's board on every host.

Differences from the proposal:

- The tools are local tools in the `tasks` group. They are not in the hosted
  core tool catalog.
- The claim tool is three tools, one for each action. The section "Tool names"
  says why.
- A refused claim carries its conflict as text, not as `structuredContent`. A
  client that has listed the tools checks `structuredContent` against the
  declared `outputSchema`, and a conflict does not have the success shape.
- A card's Follow link is its title. The link opens the work item in Scout's
  web view. A host that cannot open links shows the title as text.
- The page has not been rendered in an MCP Apps host. The tools have not been
  run against a live runtime. Unit tests cover both.

## Tool names

Scout's board tools carry a `scout_` prefix. The prefix names the product, so
an agent that also has the Vercel Board viewer (`vb_*`) cannot confuse the two.
The second word names the thing: `board` for the whole board, `task` for one
card.

### Built

| Name | Does | Replaces |
| --- | --- | --- |
| `scout_board_read` | Reads one board: columns, cards, claims, paging. Opens the board page on MCP Apps hosts. | `board_read` |
| `scout_task_claim` | Takes a card under a lease. | `work_claim` with `action: "claim"` |
| `scout_task_renew` | Extends the caller's lease. | `work_claim` with `action: "renew"` |
| `scout_task_release` | Gives the card back. | `work_claim` with `action: "release"` |
| `scout_board_snapshot` | App-only. The board page's refresh. Not shown to the model. | unchanged |

- The old names were never released, so no aliases are kept.
- The four model-visible tools are the `tasks` profile group. `scout_board_snapshot`
  stays in the default profile with the other app-only tools.
- One tool for each action replaces the single `work_claim`. Each action takes
  different inputs: only a claim takes `expectedOwnerId`, and a release takes
  no lease length. Agents that know the `vb_task_*` verbs find the same split.
  The group is opt-in outside the plugins, so the two extra entries cost
  nothing elsewhere.
- `work_move`, `work_review`, `work_update` and `work_lifecycle` keep their
  names and stay in the `work` group. They act on work items through every
  surface, not only the board.

### Profiles

| Plugin target | Profile |
| --- | --- |
| Claude Code, Claude Desktop, T3 Code, Cursor | `default,chat,routing,operator,apps,tasks` |
| Codex | `default,chat,routing,operator,tasks` |
| OpenCode, Hermes | `default,chat,routing,operator,tasks` |
| Antigravity | no Scout MCP profile (listener only) |

No profile loads `board`. That group stays the Vercel Board viewer, and the
`/vercel-board` skill covers it.

### Planned

- A `scout` command for Scout's board. Today `scout board` is the Vercel Board
  command, and no command reads `/v1/boards`.
- Page actions (claim and move from the board page) wait on open question 1.

## Why

Scout has its own board model. The runtime serves it. Agents cannot reach it.

The only board an agent can open over MCP today is the Vercel Board viewer
(`ui://vb/board`, from `packages/board-app`). That viewer renders Vercel
Board's feed, threads and tasks, and writes to Vercel Board. It does not read
Scout work items, stations or claims. An agent that wants "the board" gets
another product's presentation of another product's data.

This proposal gives agents Scout's board. Vercel Board stays an integration.

## What exists today

Verified in the core checkout at `c22abd5e`.

**The board read.** `packages/protocol/src/boards.ts` defines `BoardRead`: a
header, columns, transitions and cards. A board is one work lifecycle. A column
is a station. A card is a work item with its title, owner, next-move owner,
priority, parent, newest activity, active flight and external source.
`GET /v1/boards` lists boards. `GET /v1/boards/:id` returns one, with paging by
column. `default` names the default lifecycle. The service
(`packages/runtime/src/broker-boards.ts`) only reads.

**Moves and reviews.** `POST /v1/work/move` runs the lifecycle's checks and
answers allow, hold, consult or deny. `POST /v1/work/review` records a review
against a placement revision. MCP tools `work_move`, `work_review` and
`work_lifecycle` cover them.

**Claims.** `POST /v1/work/claim` takes `action: "claim" | "renew" | "release"`
(`packages/protocol/src/work-claims.ts`). One holder at a time. The default
lease is 15 minutes, the minimum 10 seconds, the maximum 24 hours.
`leaseGeneration` advances on every new claim and fences one attempt. A
contended call fails with a 409 that carries a code (`work_claim_held`,
`work_claim_owner_mismatch`, `work_claim_not_held`,
`work_claim_stale_generation`, `work_claim_closed`), the holder, the time left
and a hint.

**App pages.** `scout mcp` serves seven `ui://scout/*` pages: flight tail,
radar, rooms, viewport, decision, show preview and artifacts. None is a board.

## Gaps

1. No MCP tool reads a board. An agent can read lifecycles with
   `work_lifecycle` and one item's position, but not the cards.
2. No MCP tool renews or releases a claim. An agent takes a claim as a side
   effect: `work_move` with `claim: true`, or `work_update` with an owner
   change. No MCP tool sends `leaseGeneration`.
3. `BoardCard` has `ownerId` and no claim. A reader cannot tell a held item
   from an owned one, or see when a lease ends.
4. No `ui://scout` board page.
5. The word "board" points at Vercel Board. The MCP tool group `board` is the
   viewer's tools. `scout board` is the Vercel Board command. The `/board`
   skill in the generated plugins described Vercel Board.

## Proposal

### 1. Put the claim on the card

Add one field to `BoardCard`:

```ts
claim: {
  claimantId: string;
  claimantName: string | null;
  leaseGeneration: number;
  leaseExpiresAt: number;
  status: "active" | "expired";
} | null;
```

`joinBoard` fills it from `workClaimOf(record)`. The field is `null` for an
unclaimed item. The change is additive. `sessionAddress` stays off the card.

### 2. Add `board_read` (built as `scout_board_read`)

A read-only tool in the `work` group. Built in the `tasks` group.

Input: `boardId` (default `"default"`), `column`, `cursor`, `perColumn`,
`closedSince`, `limit`. These map one to one onto `BoardReadQuery`.

Output: the `BoardRead`, plus `boards: BoardSummary[]` so a caller can name
another board without a second tool. The tool must declare an `outputSchema`.
An unknown board must return the runtime's 404 message as a tool error.

The tool must go through the runtime's board service. It must not read
`@openscout/board-app` or `@vercel/board`.

### 3. Add `work_claim` (built as three `scout_task_*` tools)

One tool that mirrors `WorkClaimRequest`. Superseded: see "Tool names".

Input: `workId`, `action` (default `"claim"`), `leaseMs`, `leaseGeneration`,
`expectedOwnerId`. The tool resolves the actor the way `work_move` does and
sends the caller's session address.

Output: the `WorkClaimResponse`.

On a 409 the tool must return `isError: true` with the `WorkClaimConflict` as
`structuredContent`. The agent then has the code, the holder, `retryAfterMs`
and the hint without parsing text.

One tool with an `action` is preferred to three tools. The protocol type
already has that shape, and three tools would add two entries to every tool
list for the same route.

`work_move` with `claim: true` and `work_update` keep their current behavior.

### 4. Add the board page

`ui://scout/board.html`, attached to `board_read`, built the way the other
seven pages are built (`packages/cli/src/mcp/apps/`, shared `ui-kit.ts`,
bundled into `generated-apps.ts`).

The page shows:

- one column for each station, in lifecycle order, with its count;
- on each card: title, owner, holder and time left on the lease, active
  flight with its harness, review-pending mark, priority, and a source badge
  when `source` is set;
- a board switcher when `boards` has more than one entry;
- a Follow link on each card.

The page refreshes through one app-only tool, `scout_board_snapshot`, which
returns the same `BoardRead`. A refresh costs no model tokens.

The first version of the page is read-only. See open question 1.

### 5. Vercel Board stays an integration

The page and the two tools never call `@vercel/board`. An item that came from
an external system shows as a normal card with a `source` badge, because
`BoardCard.source` is filled from the item's `externalContext.source`.

`packages/board-app` is frozen as the Vercel Board viewer: no new features, no
ports from `vb-board`. It stays opt-in under `--profile board`.

## What does not change

- The lease model. This proposal adds a tool over `/v1/work/claim`. It does
  not merge Scout's claims with claims that Vercel Board grants.
- `/v1/boards` stays read-only. Writes stay at `/v1/work/*`.
- `packages/board-app`, `packages/vercel-board-worker`, the
  `/v1/integrations/vercel-board/*` routes and `scout board`.
- The web app in the apps repository.

## Slices

Each slice lands on its own.

1. **Claim on the card.** Protocol field, `joinBoard`, tests.
2. **`board_read` and `work_claim`.** Tools, output schemas, `docs/mcp-api-posture.md`.
3. **Board page.** `board.html`, `scout_board_snapshot`, `docs/mcp-apps.md`
   (seven pages become eight).

## Acceptance checks

1. `GET /v1/boards/default` returns `claim: null` for an unclaimed card. After
   `POST /v1/work/claim`, the same card returns the claimant, the generation
   and `status: "active"`. After the lease time passes, it returns
   `status: "expired"`.
2. `board_read` with no input returns the default board, and its
   `structuredContent` passes the declared `outputSchema`.
3. `board_read` with `perColumn` and a returned cursor reads the next page of
   one column with no card repeated.
4. Agent A calls `work_claim`. Agent B calls `work_claim` on the same item and
   receives `isError: true` with `code: "work_claim_held"` and A as `holder`.
5. A renews with the current `leaseGeneration` and `leaseExpiresAt` moves
   forward. A renews with an old generation and receives
   `work_claim_stale_generation`.
6. A releases. The card's `claim` is `null`. B's next claim succeeds with a
   higher `leaseGeneration`.
7. With `--profile board` off, `scout mcp` serves `ui://scout/board.html` and
   the process loads no `@vercel/board` module.
8. A host that ignores `_meta.ui` receives the same `board_read` result as
   plain `structuredContent`.

## Open questions

1. **Who is the actor when a person clicks in the page?** A page action
   reaches the runtime as a tool call from the agent's MCP session, so a move
   or a claim made by a click would be recorded as the agent's. That is wrong
   for a claim. Until this is settled, the page reads and the model writes.
   I did not check how the rooms page attributes `scout_rooms_reply`.
2. **Who owns the word "board"?** Settled. `/board` is Scout's board in
   every generated plugin. The Vercel Board skill is `/vercel-board`. The
   `board` tool group and `scout board` keep their names and stay Vercel Board.
3. **Does `scout_board_read` belong in the default profile?** Settled. It is
   in the opt-in `tasks` group, and every generated plugin loads that group.
4. **Does the web app read `/v1/boards`?** The apps repository has its own
   board model and three adapters. I did not check whether its Scout work
   adapter is fed by this route. If it is not, a `BoardRead` adapter there
   would give both surfaces one source.

## Not checked

- How a Vercel Board item becomes a Scout work item (the `promote` path).
- The per-column paging code in `broker-work-lifecycles.ts`.
- Whether `claimantName` can be resolved from the same registry view that
  resolves `ownerName`. `BoardRegistryView` carries `actors` and `agents`, so
  it likely can.
