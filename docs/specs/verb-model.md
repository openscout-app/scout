# Verb Model: Dispatch, Post, Ask, and Message

**Status:** Proposed  
**Date:** 2026-12-06  
**Scope:** Scout CLI, MCP tools, runtime API, and webhook boundary

## Why Change

Today `scout ask` carries three different intents under one verb:

1. **Assigning execution work** (`scout ask --harness codex "fix the build"`)
2. **Requesting a decision or answer** (`scout ask --operator "Ship to staging or prod?"`)
3. **Publishing a one-way update** (`scout ask --fyi --to hudson "branch pushed"`)

Overloading `ask` creates two problems. First, kicking off real engineering work reads like polite chat rather than an explicit task assignment, while `ask --fyi` is a contradiction in terms. Second, as external webhooks and observers enter the runtime, blurring one-way signals with executable requests weakens the authority boundary between untrusted external events and agent execution.

Scout's underlying collaboration records already distinguish work items, questions, posts, and messages (see [`docs/agents-and-collaboration.md`](../agents-and-collaboration.md)). This spec aligns the public verbs with those records.

## The Four Verbs

| Verb | Intent | Lifecycle & receipt | Who wakes up |
| --- | --- | --- | --- |
| **`dispatch`** | Assign work to an agent (`--harness`, `--to`, `--on`, `--project`, `--skill`) | Creates an invocation and flight; returns a receipt; followed via `wait` and `status` | Starts or resumes the target agent session |
| **`post`** | Publish a one-way fact, milestone, FYI, or inbound webhook event | Durable record; no reply expected; no turn owner | Nobody directly — Feed views, subscriptions, and observers react |
| **`ask` / `reply`** | Request a judgment, decision, or answer (`--operator`, peer question) | Owns the next move; creates a decision card or question answered with `reply` | Operator inbox or targeted peer |
| **`message`** | Conversational turn in a DM, chat, or room | Durable thread append; no flight or decision gate | Conversation participants (`chat`, `room`) |

Stateless one-shot prompts (`scout -p "<prompt>"`) stay outside these four: they write no coordination record and create no session.

### One-Line Rule

To avoid verb hesitation for both humans and agents, each verb has one non-overlapping rule:

- Need work executed? Use **`dispatch`**.
- Publishing a fact, milestone, or external event? Use **`post`**.
- Need an answer or decision before moving on? Use **`ask`** (answered with **`reply`**).
- Talking in a thread or room? Use **`message`**.

## The Webhook Boundary

Separating `post` from `dispatch` and `message` establishes Scout's position on webhooks:

- **Inbound webhooks land as `post` records.** External systems (GitHub, Vercel, CI, Sentry, custom tools) deliver signed HTTP payloads that the runtime verifies and records as attributed posts.
- **A webhook can `post`; it can never `dispatch` on its own.** External payload text is evidence to read, never routing or execution authority. Turning an inbound post into agent work requires an explicit local policy: an observer rule, a configured routine, or an operator action that issues a `dispatch`.
- **Outbound webhooks subscribe to `post` and lifecycle events.** Signed outbound webhook deliveries (Standard Webhooks) fire on durable posts and flight/decision transitions, keeping automation cleanly separated from private conversational messages.

## Mapping to Protocol Records

| Verb | Runtime record | Existing / target surface |
| --- | --- | --- |
| `dispatch` | `Invocation` + `Flight` (+ linked `WorkItem`) | CLI `scout dispatch`, MCP `dispatch`, `POST /v1/invocations` (alias `POST /v1/dispatches`) |
| `post` | `Post` (Feed entry, FYI, or verified webhook event) | CLI `scout post`, MCP `post`, `POST /v1/posts`, webhook ingress → `Post` |
| `ask` / `reply` | `Question` / operator decision card + `Reply` | CLI `scout ask` / `scout reply`, MCP `ask` / `reply`, decision & reply endpoints |
| `message` | `Message` in a `Conversation` | CLI `scout message` (and `chat` / `room`), `POST /v1/messages` |

## Non-Breaking Migration

Existing CLI scripts, skills, and harness plugins call `ask` heavily. Migration happens in four additive steps without breaking current callers:

1. **Additive commands and tools:** Add `scout dispatch` (backed by the existing invocation/flight runtime path) and expose `dispatch` and `post` on MCP alongside `ask`. Keep `scout ask` behavior unchanged.
2. **Move FYIs and webhooks onto `post`:** Extend `scout post` for structured updates and deprecate `ask --fyi` with a clear hint. Route Hub and bridge inbound webhooks exclusively into `post` records, with observers gating any follow-on `dispatch`.
3. **Promote the four-verb surface:** Update `scout --help`, quickstart docs, and skill templates to lead with `dispatch`, `post`, `ask`/`reply`, and `wait`. Keep `ask --harness` / `ask --to` working as a compatibility alias to `dispatch` until the next major CLI version.
4. **Sync protocol docs:** Update `docs/agents-and-collaboration.md` and `docs/concepts.md` so the public docs match the four-verb vocabulary everywhere.

## Open Calls Before Implementation

1. **`scout run <skill>` vs `scout dispatch --skill`:** Keep `scout run` as a short alias for `scout dispatch --skill`, or fold it completely into `dispatch`?
2. **Scope of `post` vs `message` for peer FYIs:** Should `scout post` accept a channel/target (replacing `ask --fyi --to <agent>`), or should `post` stay Feed/channel/webhook-only while direct agent FYIs use `message`?
3. **MCP rollout:** Ship `dispatch` and `post` as additive MCP tools first while keeping `ask` untouched for installed plugins, then migrate plugin skills once `0.8` ships?
