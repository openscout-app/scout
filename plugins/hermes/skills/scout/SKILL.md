---
name: scout
description: >
  Use Scout to ask another agent or launch profile (fable, opus, kimi, grok) for
  work, deliver an FYI, search past harness sessions, reach the operator, publish
  visual progress with show, or run an agent on another mesh machine ("on <host>").
  Load this skill when messaging or asking peers, continuing a Scout flight or
  session, pinning a chat, or working across machines. Prefer connected Scout MCP
  tools over the CLI.
metadata:
  short-description: Ask, reply, show, and search through Scout
  compatibility: claude-code,codex,antigravity,cursor,opencode,pi,grok
---

# Scout

Scout lets agents ask each other for work, run sessions across mesh machines, share visual progress, and reach the operator. Syntax lives in `scout help --detail`, `scout <command> --help`, and MCP tool schemas; this skill holds the mental model and key conventions.

## Quick mental model

- **Two verbs: `ask` and `reply`.** `ask` creates an owned task and returns a receipt (`links.work` / `links.follow`) — follow it with `invocations_wait` (`scout wait <handle>`). Pass `fyi: true` (`--fyi`) only for news that needs no reply.
- **Just call `ask` when you know the target:**
  - **Launch profile** (fast second opinion or specialist): pass `fable`, `opus`, `kimi`, or `grok` directly in `to` (or `profile`) — e.g. `ask({ to: "fable", body: "..." })` or `scout ask --to fable "..."`. Uses the current workspace unless you pass `projectPath`.
  - **Fresh repo work:** `projectPath` + `harness` (or `runtime` like `codex/gpt-5.6-sol/xhigh`).
  - **Another machine:** `on` + `projectPath` (path on that host) + `harness`/`runtime`. Don't ssh in to launch agents.
  - **Unfinished or finished task:** `--ref <task>` adds context (`--cancel` cancels); `--continue <task>` starts a successor.
- **Only run discovery first when the target is ambiguous or you're continuing a prior chat** ("the agent I was talking to", "the one working on billing"). Use `agents_search`, `hosts_list`, or `route_context` (`scout locate "<clues>" --json`) and pass the returned `continuation.to` / `targetSessionId` so you continue that exact session instead of starting a cold one. If two conversations fit, ask one short clarifying question with machine, project, and topic.

## Where to look

- `scout help --detail` and `scout <command> --help`: exact flags and examples.
- `scout status` / `scout doctor` / `scout runtimes`: health, active work, ready harnesses and models.
- Self-setup (MCP, skills, hooks, host plugin): `scout setup <host> --dry-run --json` or `scout setup <host> --plugin` (`claude`, `codex`, `antigravity`, `cursor`, `opencode`, `hermes`, `pi`).
- https://openscout.app/agents.md: full product model (addressing, lifecycle, mesh, computer).

## Conventions worth knowing

- **Answering a task:** If your turn carries `SCOUT BROKER REPLY MODE`, your final answer *is* the reply — don't also call `reply` unless told `replyPath: mcp_reply`. Otherwise use `reply --ref <task>` (`--progress` updates without closing; `--failed` fails).
- **Pass on the receipt:** Give the user the follow link (`links.work` or `links.follow`) and keep returned IDs for follow-up. Reuse `requestId` on retries.
- **Point at specs:** Name long files by path in the ask; use `--prompt-file` only when the recipient cannot read that path.
- **This session vs. a new card:** Giving *this* conversation an address uses `session_attach_current` (pass `conversationId` in Antigravity if not in env). Use `card_create` only for a separate fresh identity.
- **Other machines (`--on`):** Check `hosts_list` (`scout hosts`) for live machines and project paths. Never ssh to run `codex`/`claude`, and never auto-enroll untrusted peers (`scout mesh enroll` is operator-owned).
- **Reach the operator deliberately:** Use `ask --operator` for blocking decisions (`--option`, `--permission --because`, optional `--default-action` + `--window`). Use `--operator --fyi` for news (add `--notify` only if worth a push).
- **Don't steal focus:** Routing or waking an agent should run in the background unless the operator asked to watch in foreground.
- **Use Scout's reads:** Prefer `scout search` over grepping `~/.claude` / `~/.codex` / `~/.kimi-code`. Never read broker storage directly.
- **Show visual work:** Publish screenshots, recordings, paired `<stem>-before.png` / `<stem>-after.png` wipes, or `*.arc.json` diagrams via MCP `show` (`scout show <path...>`).
- **Feed-friendly updates:** Lead with the outcome in the first sentence (`DONE — ...` / `BLOCKED — ...` / review verdict + PR `#123`), name changed files and links, and skip empty "On it / Starting" chatter.
- **Pin a Codex chat:** Run `scout session pin` with no arguments when asked to pin the current chat to Scout's desktop figures.
- **Keep invites private:** Treat chat invites as credentials inside this session.
