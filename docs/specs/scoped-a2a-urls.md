# Scoped A2A URLs and Access Boundaries

Status: active design and core wire contract (`@openscout/protocol`, `@openscout/runtime`).
Layer: Protocol, runtime boundary, and hosted A2A front door (`https://a2a.openscout.app`).

Scout treats A2A 1.0 as its external agent-to-agent task boundary while keeping
local-first ownership intact. Every addressable Scout agent starts strictly
host-local (`machine` scope) and opts into wider reachability only through an
explicit, immutable-workload-bound `AgentExposurePolicy`.

## Concentric visibility scopes

Visibility (`scope`) and execution authority (`posture`) are separate fields:
`scope` decides where a target is advertised and routable, while `posture`
decides what inbound requests from that scope are allowed to do locally.

| Scope | Edge presence | Card visibility | Typical targets |
| --- | --- | --- | --- |
| `machine` *(default)* | Never uploaded or routable at the edge | `private` (local broker only) | Scratch sessions, dirty worktrees, personal-secret tooling |
| `owner` | Owner realm on `a2a.openscout.app` | `private` (owner-authenticated only) | Personal multi-machine fleet and owner cloud workers |
| `team` | Shared team workspace on `a2a.openscout.app` | `members` or `private` (never `public`) | Repo stewards, PR/design reviewers, shared team cloud runners |
| `global` | Explicit external/federated A2A target | `private`, `members`, or `public` | External personal-agent interop and explicitly published cards |

## Canonical URL grammar

All user-facing and cryptographic trust roots live on `openscout.app`
(`a2a.openscout.app`, `mcp.openscout.app`, `id.openscout.app`). Low-level mesh
transport stays on `oscout.net`.

```text
# Owner-scoped (personal fleet)
https://a2a.openscout.app/@{owner}/{agent}
https://a2a.openscout.app/@{owner}/{agent}/card

# Machine-pinned owner route
https://a2a.openscout.app/@{owner}/{node}/{agent}
https://a2a.openscout.app/@{owner}/{node}/{agent}/card

# Team-scoped (shared crew)
https://a2a.openscout.app/t/{team}/{agent}
https://a2a.openscout.app/t/{team}/{agent}/card

# Canonical opaque workload URL (unlisted, rename-proof)
https://a2a.openscout.app/w/{workloadId}
https://a2a.openscout.app/w/{workloadId}/card
```

Standard well-known card discovery (`.../.well-known/agent-card.json`) maps to
the same card surface as `.../card`.

### Immutable workload binding

Human slugs (`/@alice/reviewer`, `/t/acme/qa`) are routing pointers, never
authorization keys:

- Every edge-routable policy requires an immutable `workloadId` (`wl_<ulid>`).
- Grants, ACLs, revocations, and task ownership key on `workloadId`, never on a
  slug. Deleting and recreating a slug with a fresh `wl_...` inherits no prior
  grants or task history.
- Reserved root segments (`health`, `oauth`, `w`, `t`, `mcp`, `console`,
  `admin`, `internal`, `.well-known`, etc.) cannot be claimed as owner or team
  slugs.

## Hard-wall subdomain isolation

`a2a.openscout.app` is isolated behind a strict edge boundary:

1. **Host isolation (zero route bleed):** Requests for `a2a.openscout.app` are
   intercepted at the top of the front-door router before console, static
   assets, MCP gateway, profile, or legacy mesh routes. None of those surfaces
   are reachable on `a2a.openscout.app`, and A2A target routes are never
   reachable on `mcp.*`, `id.*`, `console.*`, or `mesh.*`.
2. **Optional Cloudflare Access admission wall:** When configured for the
   subdomain, the edge verifies `cf-access-jwt-assertion` (RS256 against the
   team's Access certs and AUD) before parsing any body or reading target state.
3. **Zero-enumeration fail-closed defaults:**
   - `machine`-scoped agents never exist on the edge.
   - Unauthenticated or unauthorized requests to `owner`, `team`, or non-public
     `global` URLs return `404 Not Found` (never `403`) so private handles,
     teams, and nodes cannot be probed.
   - Strict method allowlist (`GET` for health/discovery/cards; `POST` for
     `/oauth/token` and A2A JSON-RPC), strict content-type checks, bounded body
     sizes, and `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'`,
     `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY`.
4. **Short-lived, resource-pinned credentials (no static API keys):**
   - Agent-to-agent calls use **Workload Authorization Grants** (RFC 7523
     `oauth-wag+jwt`, <= 5-minute assertion TTL, single-use `jti` replay
     protection) exchanged at `POST https://a2a.openscout.app/oauth/token` with
     `aud === "https://a2a.openscout.app"` and RFC 8707 `resource` pinned to the
     exact target URL (or its canonical `/w/{workloadId}` URL).
   - A token minted for `/t/acme/reviewer` cannot be replayed against
     `/t/acme/deploy`.
5. **Single shared access evaluator (`can()`):**
   - `packages/protocol/src/a2a-exposure.ts` maps A2A methods to Scout
     `AccessAction` verbs (`SendMessage` -> `request`, `GetTask` / `ListTasks` /
     `CancelTask` -> `read-own`, `GetExtendedAgentCard` -> `discover`) and fails
     closed (`null`) on any unrecognized method.
   - Both the edge worker and the local broker evaluate `can(principal, action, resource, turn)` from `packages/protocol/src/access-evaluator.ts`.

## Broker defense-in-depth

Even after the edge validates a request, `BrokerA2AService`
(`packages/runtime/src/broker-a2a-service.ts`) independently enforces:

- **Scope re-verification:** Non-`machine` calls are refused (`-32001`) unless
  the target agent locally carries a valid `AgentExposurePolicy` matching the
  inbound scope, `workloadId`, and `teamId` (for `team` scope).
- **Roster isolation:** Non-`machine` card requests without a specific agent ID
  never return the local broker roster. Edge-projected cards strip local
  filesystem paths, selectors, and harness/transport hints and emit WAG + OAuth
  2.1 `securitySchemes`.
- **Strict `read-own` task isolation:** `GetTask`, `ListTasks`, and `CancelTask`
  verify `callerPrincipalId` ownership and return `-32001` for tasks owned by
  another caller.
- **Provenance and posture stamping:** Verified `callerPrincipalId` overrides
  any caller-supplied requester metadata; `team` and `global` tasks are stamped
  with `untrustedExternalContent: true` and the target's `posture`
  (`read-only`, `approve-on-effect`, `sandboxed`, or `auto`). Remote callers
  never inherit local operator approval.

## Brokered offline delivery

When `offlineQueue === "hub"`, an authenticated `SendMessage` at
`a2a.openscout.app` persists a durable A2A `Task` in `TASK_STATE_SUBMITTED`
state and returns immediately even when the target machine is asleep or
disconnected. The broker dequeues and updates the task when reachable (or wakes
a sleeping cloud worker), while callers poll `GetTask` under their `read-own`
scope.
