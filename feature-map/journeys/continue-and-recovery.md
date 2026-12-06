# Continue & Turn Recovery

## Entry points
- CLI task continue (`--continue <ref>`)
- Web Ready card (`Continue` / `Hold`)
- Mac Ready card (`Continue` / `Hold`)

## Preconditions
- Isolated `verify-env` runtime with completed, waiting-on-review, and failed task flights.

## Steps
1. Trigger Continue without custom text on a completed Ready flight.
2. Trigger Continue without custom text on a failed/interrupted flight.
3. Trigger Continue with explicit custom operator text.
4. Trigger Hold on a Ready flight and verify no new turn is dispatched.

## Expected proof
- Default Continue never sends a bare contextless `"Continue"` prompt.
- Interrupted/failed continuations instruct the agent to verify partial side effects before repeating work.
- Custom operator text passes through verbatim.
- Interrupted recovery retries stop permanently after the configured attempt ceiling.
