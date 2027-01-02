/**
 * Deny-by-default mesh route matrix (docs/proposals/mesh-trust-cone.md §4).
 *
 * Every broker route is classified into exactly one tier:
 *
 * - `local`   — loopback/unix-socket only, unauthenticated. The default for
 *               all control/mutation surface; remote peers can never reach it.
 * - `observe` — remote peers holding an `observe` or `control` grant may read.
 * - `control` — remote peers holding a `control` grant.
 * - `public`  — unauthenticated, remote-reachable by design: the node card and
 *               the trust enrollment handshake (rate-limited, single-use).
 * - `guest`   — signed by an owner-approved guest key from `guest_grants`
 *               (docs/proposals/scout-tailscale.md), on every transport. Peer
 *               grants never satisfy it, and guest keys satisfy nothing else.
 *
 * The matrix is tied to the checked-in route inventory
 * (broker-daemon-route-inventory.test.ts): a route without a declared tier
 * fails that test, so new routes are authenticated by construction. Method
 * does not imply tier — routes like `GET /v1/repo-watch/warm` mutate, so they
 * stay `local` and must never be promoted to `observe`.
 */

export type MeshRouteTier = "local" | "observe" | "control" | "public" | "guest" | "scoped";

export const MESH_ROUTE_TIERS: readonly MeshRouteTier[] = ["local", "observe", "control", "public", "guest", "scoped"];

/** Rank for grant-tier satisfaction checks; `local`/`public` never compare. */
const GRANT_TIER_RANK: Record<"observe" | "control", number> = { observe: 1, control: 2 };

/** The /trpc WebSocket upgrade bypasses the HTTP router; it is gated separately. */
export const TRPC_UPGRADE_ROUTE = "GET /trpc";

/**
 * "METHOD path" → tier. Parameterized paths use the inventory's `:id` shape.
 * Keys must match broker-daemon-route-inventory.test.ts exactly (plus the
 * TRPC_UPGRADE_ROUTE allowlist entry, which the inventory test exempts).
 */
const MESH_ROUTE_MATRIX: Record<string, MeshRouteTier> = {
  "GET /v1/access/readiness": "local",
  "DELETE /v1/sessions/:id/queue-followup/:id": "local",
  "GET /v1/board/channels": "local",
  "GET /v1/board/messages": "local",
  "GET /v1/board/presence": "local",
  "GET /v1/board/provider": "local",
  "GET /v1/board/tasks": "local",
  "GET /v1/fleet/provider-quotas": "local",
  "GET /v1/lineage": "local",
  "POST /v1/memory/trim": "local",
  "GET /v1/memory/radar": "local",
  "GET /v1/presence/state": "local",
  "GET /v1/sessions/:id/queue-followup": "local",
  "GET /v1/shares": "local",
  "POST /v1/board/claim": "local",
  "POST /v1/board/messages": "local",
  "POST /v1/board/provider": "local",
  "POST /v1/board/settle": "local",
  "POST /v1/board/tasks": "local",
  "POST /v1/presence/state": "local",
  "POST /v1/presence/submit-together": "local",
  "POST /v1/sessions/:id/queue-followup": "local",
  "POST /v1/sessions/:id/queue-followup/drain": "local",
  "POST /v1/shares": "local",
  "POST /v1/shares/evaluate": "local",
  "POST /v1/shares/revoke": "local",
  "GET /v1/integrations/vercel-board/dispatcher": "local",
  "GET /v1/integrations/vercel-board/boards": "local",
  "GET /v1/integrations/vercel-board/handoffs": "local",
  "GET /v1/integrations/vercel-board/messages": "local",
  "GET /v1/integrations/vercel-board/status": "local",
  "GET /v1/observers": "local",
  "POST /v1/observers/reconcile": "local",
  "GET /v1/shows": "local",
  "GET /v1/shows/:id": "local",
  "GET /v1/shows/capability": "local",
  "GET /v1/shows/events": "local",
  "GET /v1/shows/:id/bytes": "local",
  "POST /v1/integrations/vercel-board/claim": "local",
  "POST /v1/integrations/vercel-board/connect": "local",
  "POST /v1/integrations/vercel-board/follow": "local",
  "POST /v1/integrations/vercel-board/dispatcher": "local",
  "POST /v1/integrations/vercel-board/dispatcher/run": "local",
  "POST /v1/integrations/vercel-board/plan": "local",
  "POST /v1/integrations/vercel-board/lead": "local",
  "POST /v1/integrations/vercel-board/promote": "local",
  "POST /v1/integrations/vercel-board/roles": "local",
  "POST /v1/shows": "local",
  "POST /v1/shows/:id/visibility": "local",
  "GET /v1/posts": "local",
  "POST /v1/posts": "local",
  "GET /v1/routines": "local",
  "POST /v1/routines": "local",
  "POST /v1/routines/:id/cancel": "local",
  "GET /v1/trackers": "local",
  "GET /v1/trackers/:id": "local",
  "POST /v1/trackers": "local",
  "POST /v1/trackers/:id/cancel": "local",
  "GET /v1/worktrees": "local",
  "GET /v1/worktrees/retirement": "local",
  "POST /v1/worktrees/retire": "local",
  "POST /v1/worktrees/retirement/sweep": "local",
  "GET /v1/workspace/status": "local",
  "GET /v1/workspace/suggestions": "local",
  "POST /v1/workspace/ingest": "local",
  "GET /v1/feed/work": "local",
  "POST /v1/access/rpc": "scoped",
  "POST /v1/access/policy": "public",
  "POST /v1/access/admin": "local",
  "POST /v1/access/turn": "local",
  "POST /v1/mcp-events": "local",
  "POST /v1/native-session-attention": "local",
  "POST /v1/surfaces/deck": "local",

  // ── public: node card + enrollment handshake ────────────────────────────
  "GET /v1/node": "public",
  "POST /v1/trust/enroll/begin": "public",
  "POST /v1/trust/enroll/reveal": "public",

  // ── observe: read-only mesh surface for enrolled peers ──────────────────
  "GET /v1/mesh/nodes": "observe",
  // Remote-tier twins of local read routes (mesh trust cone §4): narrow
  // mounts for peer-needed reads so signed peers work in enforce mode. The
  // local-tier originals below are never widened.
  "GET /v1/mesh/invocations/:id/stream": "observe",
  // Compact node state: identity + bounded workload counts for the agents
  // homed on the answering node. The local-tier `GET /v1/home` stays
  // loopback-only; this is the narrow twin a peer's Network view may read.
  "GET /v1/mesh/node-state": "observe",
  "GET /v1/mesh/snapshot": "observe",

  // ── control: mesh peer write/forwarding surface ─────────────────────────
  // Alias resolution is an RPC-style POST read; the matrix reserves observe
  // for GET/HEAD, so its remote-tier twin rides control.
  "POST /v1/mesh/aliases/resolve": "control",
  "POST /v1/mesh/collaboration/events": "control",
  "POST /v1/mesh/collaboration/records": "control",
  // Policy-gated remote Scout Computer RPC for trusted control-tier peers.
  // The local-tier /v1/host-agent/computer/* routes and /allowances/* stay strictly local.
  "POST /v1/mesh/computer/rpc": "control",
  "POST /v1/mesh/discover": "control",
  "POST /v1/mesh/flights": "control",
  "POST /v1/mesh/flights/:id/cancel": "control",
  "POST /v1/mesh/flights/:id/steer": "control",
  "POST /v1/mesh/invocations": "control",
  "POST /v1/mesh/tasks/ask": "control",
  "POST /v1/mesh/tasks/reply": "control",
  "POST /v1/mesh/messages": "control",
  // T4 flat session dispatch: a peer asks this node to wake a session found in
  // its local harness store. Registers a cardless endpoint — control tier, the
  // same trust as forwarding an invocation here.
  "POST /v1/mesh/sessions/wake": "control",
  // Session-address lookup: a peer asks this node whether it owns one
  // `sess.<token>`. An RPC-style POST read, so it rides control like alias
  // resolution. It never wakes, starts, or substitutes a session.
  "POST /v1/mesh/sessions/resolve": "control",
  // New-session twin: a peer asks this node to start a cardless session in a
  // project that exists here. Same trust as forwarding an invocation.
  "POST /v1/mesh/sessions/start": "control",
  "POST /v1/mesh/sessions/:id/control": "control",
  "POST /v1/mesh/sessions/:id/interrupt": "control",
  "POST /v1/mesh/sessions/:id/steer": "control",
  "POST /v1/mesh/web-request": "control",
  // Cross-host session search: one bounded query over the answering host's
  // own index. Hits carry transcript snippets, so control, not observe.
  "GET /v1/mesh/knowledge/search": "control",
  // Both titles and full Markdown bodies are content, not topology.
  "GET /v1/mesh/memory/fetch": "control",
  "GET /v1/mesh/memory/radar": "control",
  // Fleet replication: this node's Spine change stream filtered to shared
  // records (shared conversations, their members and this node's messages,
  // its node and actor cards). It carries message bodies, so control, never
  // observe. The handler also requires a verified control-tier peer on remote
  // transport and closes the stream when that grant ends.
  "GET /v1/mesh/changes/stream": "control",
  // Cross-host live session radar and brief: bounded, redacted summaries over
  // the answering host's observed sessions. Carries redacted intents and tool
  // targets, so control tier (same as session search), never observe or guest.
  "GET /v1/mesh/observed-sessions/brief": "control",
  "GET /v1/mesh/observed-sessions/radar": "control",
  // Cross-host observer status: read-only view of declarative board/channel
  // observers managed by the answering host. Carries board URLs/principals,
  // so control tier, never observe or guest.
  "GET /v1/mesh/observers": "control",
  // Cross-host provider quota observations + harness readiness summary.
  "POST /v1/harnesses/login/start": "local",
  "GET /v1/harnesses/login/:id": "local",
  "POST /v1/harnesses/login/:id/callback": "local",
  "POST /v1/harnesses/login/:id/cancel": "local",
  "POST /v1/mesh/harnesses/login/start": "control",
  "GET /v1/mesh/harnesses/login/:id": "control",
  "POST /v1/mesh/harnesses/login/:id/callback": "control",
  "POST /v1/mesh/harnesses/login/:id/cancel": "control",
  "GET /v1/mesh/provider-quotas": "control",
  "GET /v1/mesh/skills": "control",
  // Cross-host bounded observed session/transcript discovery (redacted, parentChain stripped).
  "GET /v1/mesh/tail/discover": "control",
  // Cross-host bounded live flight/session tail read (redacted, requires sessionId or query).
  "GET /v1/mesh/tail/recent": "control",
  "POST /v1/tail/files": "local",
  "POST /v1/mesh/tail/files": "control",
  // Cross-machine approvals: control tier AND a per-peer share opt-in on this
  // machine (mesh-approvals.ts) — the tier alone never exposes them.
  "GET /v1/mesh/approvals/config": "local",
  "POST /v1/mesh/approvals/config": "local",
  "GET /v1/mesh/approvals/stream": "control",
  "POST /v1/mesh/approvals/decide": "control",
  "GET /v1/approvals/remote": "local",
  "GET /v1/assistant-claims": "local",
  "GET /v1/supervision-handoff": "local",
  "POST /v1/approvals/remote/decide": "local",
  "POST /v1/hosts/computer/rpc": "local",
  "POST /v1/hosts/web-request": "local",
  [TRPC_UPGRADE_ROUTE]: "control",

  // ── local: machine-local bind flip (handler also refuse-remote, §11.5/§11.9)
  "POST /v1/mesh/bind": "local",
  "GET /v1/mesh/diagnostics": "local",
  "GET /v1/mesh/peer-links": "local",
  "GET /v1/mesh/peer-mirror": "local",
  "GET /v1/mesh/peer-mirror/stream": "local",
  "POST /v1/mesh/ping": "local",
  "GET /v1/mesh/peer-read": "local",
  "GET /v1/mesh/bridge": "local",
  "POST /v1/mesh/bridge/config": "local",
  "POST /v1/mesh/bridge/control": "local",
  "POST /v1/diagnostics/reports/collect": "local",
  "POST /v1/diagnostics/reports/upload": "local",
  "POST /v1/mesh/bridge/feedback/collect": "local",
  "POST /v1/mesh/bridge/feedback/upload": "local",
  "POST /v1/mesh/bridge/inventory": "local",

  // ── local: everything else (deny by default) ────────────────────────────
  "DELETE /v1/aliases/:id": "local",
  "DELETE /v1/endpoints/:id": "local",
  "DELETE /v1/machines/:id": "local",
  "GET /.host-info": "local",
  "GET /.well-known/agent-card.json": "local",
  "GET /.well-known/jwks.json": "local",
  "GET /.well-known/oauth-authorization-server": "local",
  "GET /health": "local",
  "GET /v1/a2a/agent-card.json": "local",
  "GET /v1/a2a/agents/:id/agent-card.json": "local",
  "GET /v1/a2a/approvals": "local",
  "GET /v1/activity": "local",
  "GET /v1/agent-cards": "local",
  "GET /v1/aliases": "local",
  "GET /v1/aliases/:id/history": "local",
  "GET /v1/broker/messages": "local",
  "GET /v1/capabilities": "local",
  "GET /v1/capabilities/availability": "local",
  "GET /v1/runtime-catalog": "local",
  "GET /v1/collaboration/events": "local",
  "GET /v1/collaboration/records": "local",
  "GET /v1/derived": "local",
  "GET /v1/derived/pending": "local",
  "GET /v1/desk": "local",
  "POST /v1/desk/callout": "local",
  "POST /v1/desk/loose-end": "local",
  "GET /v1/boards": "local",
  "GET /v1/boards/:id": "local",
  "GET /v1/brief": "local",
  "GET /v1/execute": "local",
  "POST /v1/execute": "local",
  "GET /v1/work/board": "local",
  "GET /v1/work/checkpoint": "local",
  "GET /v1/work/handoff": "local",
  "GET /v1/work/lifecycles": "local",
  "GET /v1/work/moves": "local",
  "GET /v1/work/plan": "local",
  "GET /v1/work/runs": "local",
  "GET /v1/work/session-actor": "local",
  "GET /v1/work/sweeps": "local",
  "GET /v1/conversations": "local",
  "GET /v1/conversations/:id": "local",
  "GET /v1/conversations/:id/read-cursors": "local",
  "GET /v1/conversations/:id/thread-events": "local",
  "GET /v1/conversations/:id/thread-snapshot": "local",
  "GET /v1/coordination/agents": "local",
  "GET /v1/coordination/changes/stream": "local",
  "GET /v1/coordination/chats": "local",
  "GET /v1/coordination/head": "local",
  "GET /v1/coordination/inbox": "local",
  "GET /v1/coordination/stream": "local",
  "GET /v1/coordination/work": "local",
  "GET /v1/decisions": "local",
  "GET /v1/decisions/:id": "local",
  "GET /v1/deputy/leases": "local",
  "GET /v1/deputy/ledger": "local",
  "GET /v1/deliveries": "local",
  "GET /v1/delivery-attempts": "local",
  "GET /v1/dispatches": "local",
  "GET /v1/endpoints": "local",
  "GET /v1/events": "local",
  "GET /v1/events/stream": "local",
  "GET /v1/home": "local",
  // Harness settings on this login; the handler also refuses remote transport.
  "GET /v1/lifecycle/tail": "local",
  "POST /v1/lifecycle/raw": "local",
  "GET /v1/hub/share/status": "local",
  "GET /v1/hub/status": "local",
  "GET /v1/connections": "local",
  "GET /v1/hub/notifications/prefs": "local",
  "PATCH /v1/hub/notifications/prefs": "local",
  "GET /v1/hub/computer-policy": "local",
  "PATCH /v1/hub/computer-policy": "local",
  "POST /v1/hub/computer-policy/evaluate": "local",
  "GET /v1/hub/proposals": "local",
  "POST /v1/hub/access/evaluate": "local",
  "POST /v1/hub/proposals": "local",
  "POST /v1/hub/proposals/:id/approve": "local",
  "POST /v1/hub/proposals/:id/decline": "local",
  "POST /v1/hub/share/start": "local",
  "POST /v1/hub/share/stop": "local",

  "GET /v1/hooks": "local",
  "POST /v1/hooks/apply": "local",
  "POST /v1/hooks/remove": "local",
  "GET /v1/inbox": "local",
  "GET /v1/inbox/stream": "local",
  "GET /v1/integrations/setup": "local",
  "GET /v1/invocations/:id": "local",
  "GET /v1/invocations/:id/lifecycle": "local",
  "GET /v1/invocations/:id/stream": "local",
  "GET /v1/machines": "local",
  "GET /v1/machines/:id": "local",
  "GET /v1/manual-review/board-routines": "local",
  "GET /v1/manual-review/board-ticket": "local",
  "POST /v1/manual-review/board-accept": "local",
  "GET /v1/manual-review/occurrences": "local",
  "GET /v1/message-reactions": "local",
  "GET /v1/messages": "local",
  "GET /v1/messages/:id": "local",
  "GET /v1/missions/:id/log": "local",
  "GET /v1/terminal-hosts/herdr/workspaces": "local",
  "GET /v1/terminal-sessions": "local",
  "POST /v1/terminal-sessions/intake": "local",
  "GET /v1/host/inventory": "local",
  "GET /v1/host-agent/terminals": "local",
  "POST /v1/host-agent/terminals/focus": "local",
  "GET /v1/host-agent/computer/capabilities": "local",
  "POST /v1/host-agent/computer/start": "local",
  "POST /v1/host-agent/computer/activate": "local",
  "POST /v1/host-agent/computer/window/frame": "local",
  "POST /v1/host-agent/computer/window/set-frame": "local",
  "GET /v1/host-agent/computer/allowances": "local",
  "POST /v1/host-agent/computer/allowances/remove": "local",
  "POST /v1/host-agent/computer/allowances/remove-all": "local",
  "POST /v1/host-agent/computer/allowances/show": "local",
  "GET /v1/host-agent/computer/drive/status": "local",
  "POST /v1/host-agent/computer/drive/begin": "local",
  "POST /v1/host-agent/computer/drive/touch": "local",
  "POST /v1/host-agent/computer/drive/release": "local",
  "GET /v1/host-agent/computer/browser-lease/status": "local",
  "POST /v1/host-agent/computer/browser-lease/acquire": "local",
  "POST /v1/host-agent/computer/browser-lease/note": "local",
  "POST /v1/host-agent/computer/browser-lease/release": "local",
  "POST /v1/host-agent/computer/windows/order": "local",
  "GET /v1/host-agent/computer/wm/windows": "local",
  "POST /v1/host-agent/computer/wm/arrange": "local",
  "POST /v1/host-agent/computer/wm/stage": "local",
  "POST /v1/host-agent/computer/wm/undo": "local",
  "POST /v1/host-agent/computer/windows/list": "local",
  "POST /v1/host-agent/computer/inspect": "local",
  "POST /v1/host-agent/computer/ocr": "local",
  "POST /v1/host-agent/computer/screenshot": "local",
  "POST /v1/host-agent/computer/click": "local",
  "POST /v1/host-agent/computer/scroll": "local",
  "POST /v1/host-agent/computer/drag": "local",
  "POST /v1/host-agent/computer/key": "local",
  "POST /v1/host-agent/computer/text": "local",
  "POST /v1/host-agent/computer/press": "local",
  "POST /v1/host-agent/computer/set-value": "local",
  "POST /v1/host-agent/computer/launch": "local",
  "POST /v1/host-agent/computer/screen/open": "local",
  "POST /v1/host-agent/computer/record/stop": "local",
  "POST /v1/host-agent/computer/screen/close": "local",
  "POST /v1/host-agent/computer/screen/status": "local",
  "POST /v1/host-agent/computer/screen/snapshot": "local",
  "POST /v1/host-agent/computer/screen/pip": "local",
  "POST /v1/host-agent/computer/screen/place": "local",
  "POST /v1/host-agent/computer/screen/focus": "local",
  "POST /v1/host-agent/computer/screen/share": "local",
  "POST /v1/host-agent/computer/screen/record/start": "local",
  "POST /v1/host-agent/computer/screen/record/stop": "local",
  "GET /v1/observed-sessions": "local",
  "GET /v1/observed-sessions/brief": "local",
  "GET /v1/observed-sessions/materials": "local",
  "GET /v1/observed-sessions/normalized": "local",
  "GET /v1/observed-sessions/radar": "local",
  "GET /v1/observed-sessions/raw": "local",
  "GET /v1/observed-sessions/resolve": "local",
  "GET /v1/pairing/sessions": "local",
  "GET /v1/permissions/advise": "local",
  "GET /v1/permissions/history": "local",
  "POST /v1/permissions/history/rule": "local",
  "GET /v1/permissions/log": "local",
  "GET /v1/permissions/mode": "local",
  "GET /v1/permissions/chains": "local",
  "GET /v1/permissions/pending": "local",
  "POST /v1/permissions/mode": "local",
  "GET /v1/permissions/rules": "local",
  "GET /v1/permissions/rules/dry-run": "local",
  "GET /v1/permissions/stats": "local",
  "GET /v1/repo-diff/worktree": "local",
  "GET /v1/provider-quotas": "local",
  "GET /v1/repo-watch/snapshot": "local",
  // mutates despite being a GET — never observe
  "GET /v1/repo-watch/warm": "local",
  // Receipt recovery exposes requester results and may persist recovered state.
  "GET /v1/request-receipts/:id": "local",
  "POST /v1/request-receipts/:id/close-unaccepted": "local",
  "GET /v1/roles/assignments": "local",
  "GET /v1/roles/catalog": "local",
  "GET /v1/roles/slots": "local",
  "GET /v1/roles/definitions": "local",
  "GET /v1/roles/:id/stage": "local",
  "GET /v1/roles/:id/wake": "local",
  "POST /v1/roles/:id/materialize": "local",
  "POST /v1/roles/:id/memory": "local",
  "POST /v1/roles/:id/publish": "local",
  "POST /v1/roles/:id/seen": "local",
  "GET /v1/scopes/match": "local",
  "GET /v1/roster": "local",
  "GET /v1/session-names": "local",
  "GET /v1/sessions/:id/graph": "local",
  "GET /v1/notification-routing": "local",
  "GET /v1/agent-directory": "local",
  "GET /v1/tail/discover": "local",
  "GET /v1/tail/recent": "local",
  "GET /v1/tail/stream": "local",
  "GET /v1/budget/usage": "local",
  "GET /v1/budget/sessions/:id": "local",
  "GET /v1/budget/summary": "local",
  "POST /v1/budget/usage": "local",
  "GET /v1/tail/usage": "local",
  "GET /v1/thread-watches/:id/stream": "local",
  "GET /v1/topology/snapshot": "local",
  "GET /v1/trust/enroll/sessions": "local",
  "GET /v1/trust/enroll/status": "local",
  "GET /v1/trust/peers": "local",
  "GET /v1/web/status": "local",
  "OPTIONS /v1/web/restart": "local",
  "OPTIONS /v1/web/start": "local",
  "OPTIONS /v1/web/status": "local",
  "PATCH /v1/aliases/:id": "local",
  "PATCH /v1/machines/:id": "local",
  "POST /a2a": "local",
  "POST /v1/a2a/agents/:id/rpc": "local",
  "POST /v1/a2a/approvals/:id/decide": "local",
  "POST /v1/a2a/rpc": "local",
  "POST /v1/actors": "local",
  "POST /v1/agent-cards": "local",
  "POST /v1/agents": "local",
  "POST /v1/aliases": "local",
  "POST /v1/aliases/resolve": "local",
  "POST /v1/roster/import": "local",
  "POST /v1/roster/projects/code": "local",
  "POST /v1/roster/resolve": "local",
  "POST /v1/session-names": "local",
  "POST /v1/bindings": "local",
  "POST /v1/collaboration/events": "local",
  "POST /v1/collaboration/records": "local",
  "POST /v1/collaboration/records/:id/invoke": "local",
  "POST /v1/work/checkpoint": "local",
  "POST /v1/work/claim": "local",
  "POST /v1/work/handoff": "local",
  "POST /v1/work/lifecycles": "local",
  "POST /v1/work/move": "local",
  "POST /v1/work/plan": "local",
  "POST /v1/work/review": "local",
  "POST /v1/work/retry": "local",
  "POST /v1/work/start": "local",
  "POST /v1/work/sweeps": "local",
  "POST /v1/work/update": "local",
  "POST /v1/derived": "local",
  "POST /v1/commands": "local",
  "POST /v1/conversations": "local",
  "POST /v1/conversations/:id/read-cursors": "local",
  "POST /v1/conversations/:id/corrections": "local",
  "POST /v1/conversations/:id/questions/:id/respond": "local",
  "POST /v1/conversations/:id/pins": "local",
  "POST /v1/conversations/:id/threading": "local",
  "POST /v1/conversations/:id/archive": "local",
  "GET /v1/conversations/:id/threads": "local",
  "GET /v1/bindings": "local",
  "GET /v1/agents/:id/threading": "local",
  "GET /v1/agents/search": "local",
  "POST /v1/agents/:id/threading": "local",
  "POST /v1/conversations/:id/title": "local",
  "POST /v1/decisions/answer": "local",
  "POST /v1/deputy/evaluate": "local",
  "POST /v1/deputy/ledger/:id/ack": "local",
  "GET /v1/skills": "local",
  "POST /v1/skills/run": "local",
  "POST /v1/deliver": "local",
  "POST /v1/deliveries/claim": "local",
  "POST /v1/deliveries/status": "local",
  "POST /v1/delivery-attempts": "local",
  "POST /v1/durable-actions": "local",
  "POST /v1/durable-actions/:id/heartbeat": "local",
  "POST /v1/manual-review/occurrences": "local",
  "POST /v1/manual-review/dispatches": "local",
  "POST /v1/manual-review/board-routines": "local",
  "POST /v1/manual-review/board-preview": "local",
  "POST /v1/manual-review/board-runs": "local",
  "POST /v1/endpoints": "local",
  "POST /v1/external-sessions/ack": "local",
  "POST /v1/external-sessions/attach": "local",
  "POST /v1/external-sessions/get": "local",
  "POST /v1/external-sessions/poll": "local",
  "POST /v1/external-sessions/reply": "local",
  "POST /v1/flights": "local",
  "POST /v1/flights/:id/cancel": "local",
  "POST /v1/flights/:id/steer": "local",
  "GET /v1/sessions/:id/control": "local",
  "POST /v1/sessions/:id/control": "local",
  "POST /v1/sessions/:id/control/hook-claim": "local",
  "POST /v1/sessions/:id/interrupt": "local",
  "POST /v1/sessions/:id/steer": "local",
  "POST /v1/inbox/ack": "local",
  "POST /v1/inbox/claim": "local",
  "POST /v1/inbox/nack": "local",
  "POST /v1/integrations/rex/start": "local",
  "POST /v1/integrations/rex/status": "local",
  "POST /v1/integrations/setup": "local",
  "POST /v1/invocations": "local",
  "POST /v1/local-sessions/attach": "local",
  "POST /v1/local-sessions/detach": "local",
  "POST /v1/local-sessions/ensure": "local",
  "POST /v1/machines/scan": "local",
  "POST /v1/message-reactions": "local",
  "POST /v1/message-reactions/remove": "local",
  "POST /v1/messages": "local",
  "POST /v1/messages/reply": "local",
  "POST /v1/missions/:id/log": "local",
  "POST /v1/nodes": "local",
  // Operator authorization; the handler also refuses remote transport.
  "POST /v1/operator-requests/dismiss": "local",
  "POST /v1/pairing/attach": "local",
  "POST /v1/pairing/detach": "local",
  // Operator authorization; the handler also refuses remote transport.
  "GET /v1/permissions/classifier": "local",
  "POST /v1/cloud-steer-approvals": "local",
  "POST /v1/permissions/classifier": "local",
  "POST /v1/permissions/classifier/test": "local",
  "POST /v1/permissions/decide": "local",
  "POST /v1/permissions/desktop": "local",
  "POST /v1/permissions/hold": "local",
  "POST /v1/permissions/chains": "local",
  "POST /v1/permissions/chains/:id/revoke": "local",
  "POST /v1/permissions/chains/:id/stop": "local",
  "POST /v1/permissions/native": "local",
  "POST /v1/permissions/native/output": "local",
  "POST /v1/permissions/native/wait": "local",
  "POST /v1/permissions/rules": "local",
  "POST /v1/rendezvous/match": "local",
  "POST /v1/repo-watch/warm": "local",
  "POST /v1/roles/assignments": "local",
  "POST /v1/roles/assignments/:id/revoke": "local",
  "POST /v1/roles/slots/:id": "local",
  "POST /v1/roles/slots/:id/pass": "local",
  "POST /v1/tasks/notify": "local",
  "POST /v1/tasks/ready/decide": "local",
  "POST /v1/thread-watches/close": "local",
  "POST /v1/thread-watches/open": "local",
  "POST /v1/thread-watches/renew": "local",
  "POST /v1/topology/nudge": "local",
  // operator approval is a local act (loopback only)
  "POST /v1/trust/enroll/approve": "local",
  "POST /v1/trust/enroll/reject": "local",
  // trusted_peers operator surface (peers/grant/revoke/restore) — local acts
  "POST /v1/trust/grant": "local",
  "POST /v1/trust/restore": "local",
  "POST /v1/trust/revoke": "local",
  "POST /v1/web/restart": "local",
  "POST /v1/announce": "local",
  "POST /v1/asks/fallback-runs": "local",
  "POST /v1/web/start": "local",

  // Delegated handlers were already default-local; make that policy explicit.
  "GET /v1/attachments/capability": "local",
  "POST /v1/attachments/read": "local",
  "POST /v1/messages/with-attachments": "local",
  "POST /v1/operator/notify-with-attachment": "local",
  "POST /v1/notify": "local",
  "GET /v1/notifications": "local",
  "GET /v1/notifications/:id": "local",
  "POST /v1/notifications/:id/ack": "local",
  "GET /v1/telemetry/agents": "local",
  "GET /v1/telemetry/sessions": "local",
  "GET /v1/telemetry/sessions/:id": "local",
  "GET /v1/telemetry/sessions/:id/tail": "local",

  // ── guest: owner-approved guest keys only (never mesh peers)
  "GET /v1/guest/agents": "guest",
  "GET /v1/guest/asks/:id": "guest",
  "GET /v1/guest/whoami": "guest",
  "POST /v1/guest/asks": "guest",
  "POST /v1/guest/sessions/attach": "guest",
  "POST /v1/guest/sessions/get": "guest",
  "POST /v1/guest/sessions/poll": "guest",
  "POST /v1/guest/sessions/ack": "guest",
  "POST /v1/guest/sessions/reply": "guest",

  // guest grant administration is a local owner act (loopback only)
  "GET /v1/flights": "local",
  "GET /v1/flights/:id": "local",
  "GET /v1/guest-grants": "local",
  "POST /v1/guest-grants": "local",
  "POST /v1/guest-grants/revoke": "local",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Compile metadata once. The live gate always uses the fixed module matrix;
 * this factory also lets tests compare registrations with the previous policy. */
export function compileMeshRouteMatrix(matrix: Readonly<Record<string, MeshRouteTier>>) {
  const exactTiers = new Map<string, MeshRouteTier>();
  const patternTiers: Array<{ regex: RegExp; tier: MeshRouteTier }> = [];
  for (const [route, tier] of Object.entries(matrix)) {
    const [method, path] = route.split(" ", 2);
    if (!method || !path) {
      throw new Error(`malformed mesh route matrix entry: ${route}`);
    }
    if (path.includes(":")) {
      const regex = new RegExp(
        `^${method} ${path.split("/:").map((segment, index) => {
          if (index === 0) {
            return escapeRegExp(segment);
          }
          // each "/:param" segment matches exactly one path segment
          const rest = segment.replace(/^[^/]+/, "");
          return `/[^/]+${escapeRegExp(rest)}`;
        }).join("")}$`,
      );
      patternTiers.push({ regex, tier });
    } else {
      exactTiers.set(route, tier);
    }
  }

  return (method: string, pathname: string): MeshRouteTier => {
    const key = `${method.toUpperCase()} ${pathname}`;
    const exact = exactTiers.get(key);
    if (exact) {
      return exact;
    }
    for (const { regex, tier } of patternTiers) {
      if (regex.test(key)) {
        return tier;
      }
    }
    return "local";
  };
}

const registeredRouteTier = compileMeshRouteMatrix(MESH_ROUTE_MATRIX);

/** A snapshot of the declared matrix, for inventory cross-checks. */
export function meshRouteMatrixEntries(): Record<string, MeshRouteTier> {
  return { ...MESH_ROUTE_MATRIX };
}

/**
 * Tier for a concrete request. Unknown routes fall back to `local` — deny by
 * default, so an unmapped route is never accidentally remote-reachable.
 */
export function meshRouteTierFor(method: string, pathname: string): MeshRouteTier {
  return registeredRouteTier(method, pathname);
}

/**
 * Whether a peer grant tier satisfies a route tier. `local` routes are never
 * satisfiable by a remote grant; `public` routes need no grant.
 */
export function grantSatisfiesRouteTier(
  grantTier: "observe" | "control",
  routeTier: MeshRouteTier,
): boolean {
  if (routeTier === "observe" || routeTier === "control") {
    return GRANT_TIER_RANK[grantTier] >= GRANT_TIER_RANK[routeTier];
  }
  return routeTier === "public";
}
