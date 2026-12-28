---
name: show
description: Publish screenshots, recordings, diffs, architecture diagrams, or a brief folder to a clickable Scout Show discussion URL. Trigger with `/show` or when the user asks to show, share, or package visual progress, a before/after comparison, or a review packet in Scout.
---

# Scout Show (`/show`)

Publish local workspace artifacts to a clickable Scout Show page (`url`) using the Scout MCP `show` tool (or `scout show` CLI inside `/swarm` workers where MCP is unavailable).

## 1. Select the Right Payload

Choose the tightest bundle that answers what the operator wants to see:

- **Single artifact**: pass `path` for one screenshot, recording, diagram (`*.arc.json`), or Markdown brief.
- **Before / After wipe**: pair `<stem>-before.png` and `<stem>-after.png` (or `before.png` and `after.png`) in `paths` so Scout Show enables the interactive Before / After wipe automatically.
- **Multi-file packet**: pass `paths` for a small ordered set of screenshots, diagrams, and documents.
- **Brief folder**: point `path` at a directory containing `SHOW.md` or `README.md` to bundle referenced visuals and receipts deterministically.
- **Architecture diff**: include `*.arc.json` with `nodeData.<id>.source.path` to enable live diff badges and click-to-slice code diffs.

## 2. Pick Audience & Framing

Match `audience` to the user's intent (or explicit `/show review`, `/show social`, `/show pair`):

- `pair` (default): collaborator working view — full context, visuals, and receipts.
- `review`: PR or design review — concise summary, clear `title`, and specific `questions` for decisions.
- `social`: public share — strips internal receipts and metadata; confirm no private paths or names remain in visuals or copy.

## 3. Execute

### Top-level session (MCP `show` tool)

Call `show` directly with:
- `path` or `paths` (workspace files only)
- `title`: short, concrete headline
- `caption`: 1–2 sentences of context
- `questions`: concrete open decisions for the operator (when relevant)
- `audience`: `pair` | `review` | `social`
- `currentDirectory`: absolute path of your project or worktree, when the MCP server may have started somewhere else (relative paths resolve from it, and files must be inside it)

Re-showing the same path creates a new version automatically.

### `/swarm` worker (no MCP mounted)

Invoke the CLI directly as the first token (no `cd`, wrappers, or shell substitutions):

```bash
scout show <path> [more-paths...] --title "Short headline" --caption "Context" --audience pair
```

Add `--question "..."` (repeatable) for open decisions.

## 4. Safety & Return Rules

- **Never show secrets**: never publish `.env` files, tokens, keys, credentials, one-time codes, or raw harness transcripts.
- **Preserve the URL**: return the exact clickable `url` returned by `show` (plus version or open questions if present) without re-summarizing the entire artifact.
