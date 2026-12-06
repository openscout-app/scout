# Scout Feature Map & Verification Contract

This directory maps Scout's user-facing journeys for cross-surface verification
(CLI, MCP, Web, Mac, iOS, and native harness hooks).

## Rules

1. **No brittle implementation details.** Journey recipes must not contain CSS
   selectors, React/Swift component names, or internal source file paths. They
   describe what a person or agent does and what they must observe.
2. **Every entry point needs proof.** A bug fix or behavior change is verified
   only when *every* entry point listed for the affected journey has recorded
   proof (test output, CLI transcript, or screenshot/trace). Fixing Web while
   leaving Mac broken is not a verified fix.
3. **Never drive the operator's live runtime.** Always reproduce and verify
   against an isolated environment created by `bun run scripts/verify-env.ts`
   (private `OPENSCOUT_HOME`, private ports, private harness directories). Never
   point verification scripts at port `43110` or `~/.openscout/state`.

## Journeys

| Journey | File | Primary Entry Points |
| --- | --- | --- |
| Ask & Receipt | [ask-and-receipt.md](./journeys/ask-and-receipt.md) | CLI, MCP, Web, Mac, Mesh Peer |
| Native Permission Approval | [native-permission-approval.md](./journeys/native-permission-approval.md) | Claude Hook, Antigravity Hook, Web, Mac, Terminal |
| Decision Cards & Attention | [decision-cards-and-attention.md](./journeys/decision-cards-and-attention.md) | CLI, MCP, Web, Mac, Phone |
| Continue & Turn Recovery | [continue-and-recovery.md](./journeys/continue-and-recovery.md) | CLI, Web, Mac |
| Observed Sessions & Radar | [observed-sessions-and-radar.md](./journeys/observed-sessions-and-radar.md) | CLI, Web, Mac |
