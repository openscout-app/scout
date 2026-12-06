# Observed Sessions & Radar

## Entry points
- CLI (`scout radar`, `scout search`)
- Web sidebar & session reader
- Mac sidebar & session reader

## Preconditions
- Isolated `verify-env` with seeded Claude, Codex, and subagent transcript fixtures.

## Steps
1. List active and recent sessions via Radar and confirm every seeded session appears with accurate state (active vs. idle vs. waiting).
2. Open a newly created session immediately after its transcript lands on disk (without waiting for cache TTL expiry).
3. Open a session referenced by its qualified session address from both Web and Mac.
4. Open a subagent transcript nested beneath a parent session.

## Expected proof
- Every session listed as active or recent opens cleanly across CLI, Web, and Mac with zero spurious `Session unavailable` errors.
- Qualified session prefixes are preserved end-to-end rather than stripped to colliding bare UUIDs.
- Newly written transcripts are discoverable immediately on cache miss.
