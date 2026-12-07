# Native Permission Approval

## Entry points
- Claude Code `PermissionRequest` hook
- Antigravity `PreToolUse` / `PostToolUse` / `Stop` hook
- Web / Mac / Phone approval card
- Direct terminal approval in the native harness

## Preconditions
- Isolated `verify-env` runtime with private harness config directories.
- Native session fixture waiting on a tool approval prompt.

## Steps
1. Trigger a routine in-policy read tool call when no Scout policy rules exist and confirm fast deferral without creating an operator card.
2. Trigger an escalated tool call (for example, an unsandboxed command or protected write) and confirm one approval card opens.
3. Approve or deny from a Scout surface and confirm the hook receives the exact decision and clears the waiting state.
4. Repeat step 2, disconnect the hook poll briefly, reconnect with the same request ID, and confirm the delivered decision still reaches the hook.
5. Repeat step 2 and answer directly in the terminal instead; confirm Scout closes the card and never delivers a duplicate decision.

## Expected proof
- Routine non-escalated reads never pin an approval card.
- Escalated calls deliver Allow or Deny once and close cleanly.
- Answering in the terminal closes the Scout card and rejects late surface clicks.
- Unconfirmed deliveries fail closed and never silently approve later.
