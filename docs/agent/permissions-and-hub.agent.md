# Permissions and the operator hub

## Role

The operator hub stores access policy. The permission supervisor decides
what Scout can answer for a harness. The deputy ledger records decisions
made on the operator’s behalf.

## Model

Keep three questions separate: may this principal reach the target, may it
use this computer capability, and may Scout continue this particular tool
call? A proposal previews a policy change. It does not apply one.

## Invariants

- Evaluate principal access and computer policy against the stored rules.
  Keep the proposed change, rationale, request ID and proposer tied together.
- For a managed prompt or native tool call, check the effective working
  directory, grant, rules and risk. Respect the decisions the harness
  actually offers. A question for the operator stays with the operator.
- Preserve unrelated settings when installing or removing Scout hooks.
- Append a review referencing the original deputy entry. A review does
  not rewrite the decision or authorize another call.

## Forbidden

Never treat a hook installation, a policy preview or a ledger entry as a
permission grant. Do not use a project allow rule to answer an operator prompt.

## Code map

Under `packages/runtime/src`:

- `operator-hub.ts`: proposal identity, policy previews, evaluation and storage.
- `continuation/`: dialog parsing, grants, rules, risk and continuation policy.
- `permission-supervisor.ts`: managed and native verdicts.
- `harness-hooks.ts`: harness settings and Scout hook ownership.
- `deputy-ledger.ts`: append-only decisions and reviews.

## Verification

From `packages/runtime/src`:

```sh
bun test ./permission-supervisor.test.ts ./harness-hooks.test.ts ./deputy-ledger.test.ts
bun test ./continuation/chain-grants.test.ts ./continuation/permission-classifier.test.ts
```
