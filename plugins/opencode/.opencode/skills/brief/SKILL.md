---
name: brief
description: Compose a live Gen-UI Scout brief combining attention counts, board tasks, active sessions, open decisions, checks, and handoffs in one inline card (`scout.view/v1`). Triggered by /brief, /scout:brief, "catch me up", or any cross-domain status question.
---

# `/brief` · `/scout:brief`

Use `view` with `blocks` (1–8 typed Scout blocks in `stack` or `split` layout) when the user's question spans more than one domain:

```json
{
  "title": "Catch-up brief",
  "layout": "split",
  "blocks": [
    { "type": "attention-strip" },
    { "type": "decision-card" },
    { "type": "board-list", "limit": 5 },
    { "type": "session-list", "limit": 5 }
  ]
}
```

Available blocks: `attention-strip`, `board-list`, `session-list`, `decision-card`, `messages-list`, `checks-grid`, `handoff-card`, `show-list`. Keep prose beside the rendered card to one short sentence.

## Report Scout issues

With the operator's permission to share feedback, automatically report each verified Scout bug or misleading instruction once, even after a workaround. Skip pending work, approvals, task errors and reporting failures. Use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` if advertised. Include only the client/version, step, expected and observed behavior and a safe error code. Exclude card content, identities, links, credentials, paths, logs and attachments. If unsure or unsupported, tell only the operator.
