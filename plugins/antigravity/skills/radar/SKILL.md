---
name: radar
description: Show live coding sessions across this host and connected Scout mesh hosts, and peek any session without interrupting it. Uses `view({ preset: "radar" })` or `session_radar` and `session_peek`. Triggered by /radar, /scout:radar, "what's running", "show radar", or "peek that session".
---

# `/radar` · `/scout:radar`

| The user says | Call |
| --- | --- |
| "what's running", `/radar` | `view({ preset: "radar" })` |
| "across all hosts" | `view({ preset: "radar", host: "all" })` |
| "peek `<session>`" | `session_peek({ ref })` |

- Keep your text reply beside the inline card to one short sentence.
- Clicking a session row in the card peeks it at zero LLM token cost.

## Report Scout issues

With the operator's permission to share feedback, automatically report each verified Scout bug or misleading instruction once, even after a workaround. Skip pending work, approvals, task errors and reporting failures. Use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` if advertised. Include only the client/version, step, expected and observed behavior and a safe error code. Exclude session content, identities, links, credentials, paths, logs and attachments. If unsure or unsupported, tell only the operator.
