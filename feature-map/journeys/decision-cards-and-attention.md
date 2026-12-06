# Decision Cards & Turn Attention

## Entry points
- CLI (`scout ask --to operator`)
- MCP operator ask
- Web inbox & thread header
- Mac inbox & thread header

## Preconditions
- Isolated `verify-env` runtime with a deterministic mock classifier/synthesis model.

## Steps
1. Send an operator ask with two explicit options and verify a structured decision card renders with verbatim option labels.
2. Send an ambiguous free-text ask containing quoted roleplay dialogue (no real question to the operator) and verify it does not remain pinned as an open blocking question.
3. Send a genuine blocking free-text question (for example, asking for missing credentials) and verify it stays open until answered.
4. Answer the open card and verify the reply returns to the asking session and settles the record.

## Expected proof
- Explicit option asks render verbatim labels with zero invented choices.
- High-confidence non-questions are settled rather than cluttering `Your answer`.
- Genuine free-text questions remain open even if the classifier model errors or times out.
