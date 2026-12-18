import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { scoutBrokerPaths } from "@openscout/protocol";

import {
  delegatedRouteInventory,
  literalRouteBranches,
  type LiteralRouteBranch,
} from "./broker-route-inventory.js";
import {
  meshRouteMatrixEntries,
  MESH_ROUTE_TIERS,
  TRPC_UPGRADE_ROUTE,
} from "./mesh-route-matrix.js";

function routerSource(fileName: string): string {
  return readFileSync(join(import.meta.dir, fileName), "utf8");
}

function brokerHttpRouterSource(): string {
  return routerSource("broker-http-router.ts");
}

// The checked-in broker HTTP route inventory ("METHOD path", sorted). This is
// the wire contract served by broker-http-router.ts and its transitive
// delegated HTTP handlers (discovered from called relative imports). If a test run diffs against this list,
// a route was added, dropped, or renamed: update the list only when the change
// is intentional, and remember mesh (/v1/mesh/*) and A2A paths are external
// contracts consumed by peer brokers and outside clients. Every route here
// must also carry a tier in mesh-route-matrix.ts (deny by default).
const expectedRouteInventory = [
  "DELETE /v1/aliases/:id",
  "DELETE /v1/endpoints/:id",
  "DELETE /v1/machines/:id",
  "GET /.host-info",
  "GET /.well-known/agent-card.json",
  "GET /.well-known/jwks.json",
  "GET /.well-known/oauth-authorization-server",
  "GET /health",
  "GET /v1/a2a/agent-card.json",
  "GET /v1/a2a/agents/:id/agent-card.json",
  "GET /v1/a2a/approvals",
  "GET /v1/access/readiness",
  "GET /v1/activity",
  "GET /v1/agent-cards",
  "GET /v1/agents/:id/threading",
  "GET /v1/aliases",
  "GET /v1/aliases/:id/history",
  "GET /v1/approvals/remote",
  "GET /v1/assistant-claims",
  "GET /v1/attachments/capability",
  "GET /v1/bindings",
  "GET /v1/board/channels",
  "GET /v1/board/messages",
  "GET /v1/board/presence",
  "GET /v1/board/provider",
  "GET /v1/board/tasks",
  "GET /v1/boards",
  "GET /v1/boards/:id",
  "GET /v1/brief",
  "GET /v1/broker/messages",
  "GET /v1/budget/sessions/:id",
  "GET /v1/budget/summary",
  "GET /v1/budget/usage",
  "GET /v1/capabilities",
  "GET /v1/capabilities/availability",
  "GET /v1/collaboration/events",
  "GET /v1/collaboration/records",
  "GET /v1/connections",
  "GET /v1/conversations",
  "GET /v1/conversations/:id",
  "GET /v1/conversations/:id/read-cursors",
  "GET /v1/conversations/:id/thread-events",
  "GET /v1/conversations/:id/thread-snapshot",
  "GET /v1/conversations/:id/threads",
  "GET /v1/decisions",
  "GET /v1/decisions/:id",
  "GET /v1/deliveries",
  "GET /v1/delivery-attempts",
  "GET /v1/derived",
  "GET /v1/derived/pending",
  "GET /v1/desk",
  "GET /v1/endpoints",
  "GET /v1/events",
  "GET /v1/events/stream",
  "GET /v1/execute",
  "GET /v1/feed/work",
  "GET /v1/flights",
  "GET /v1/flights/:id",
  "GET /v1/guest-grants",
  "GET /v1/guest/agents",
  "GET /v1/guest/asks/:id",
  "GET /v1/guest/whoami",
  "GET /v1/harnesses/login/:id",
  "GET /v1/home",
  "GET /v1/hooks",
  "GET /v1/host-agent/computer/allowances",
  "GET /v1/host-agent/computer/browser-lease/status",
  "GET /v1/host-agent/computer/capabilities",
  "GET /v1/host-agent/computer/drive/status",
  "GET /v1/host-agent/computer/wm/windows",
  "GET /v1/host-agent/terminals",
  "GET /v1/hub/computer-policy",
  "GET /v1/hub/notifications/prefs",
  "GET /v1/hub/proposals",
  "GET /v1/hub/status",
  "GET /v1/inbox",
  "GET /v1/inbox/stream",
  "GET /v1/integrations/setup",
  "GET /v1/integrations/vercel-board/boards",
  "GET /v1/integrations/vercel-board/dispatcher",
  "GET /v1/integrations/vercel-board/handoffs",
  "GET /v1/integrations/vercel-board/messages",
  "GET /v1/integrations/vercel-board/status",
  "GET /v1/invocations/:id",
  "GET /v1/invocations/:id/lifecycle",
  "GET /v1/invocations/:id/stream",
  "GET /v1/lifecycle/tail",
  "GET /v1/lineage",
  "GET /v1/machines",
  "GET /v1/machines/:id",
  "GET /v1/manual-review/board-routines",
  "GET /v1/manual-review/board-ticket",
  "GET /v1/manual-review/occurrences",
  "GET /v1/mesh/approvals/config",
  "GET /v1/mesh/approvals/stream",
  "GET /v1/mesh/bridge",
  "GET /v1/mesh/changes/stream",
  "GET /v1/mesh/diagnostics",
  "GET /v1/mesh/harnesses/login/:id",
  "GET /v1/mesh/invocations/:id/stream",
  "GET /v1/mesh/knowledge/search",
  "GET /v1/mesh/node-state",
  "GET /v1/mesh/nodes",
  "GET /v1/mesh/observed-sessions/brief",
  "GET /v1/mesh/observed-sessions/radar",
  "GET /v1/mesh/observers",
  "GET /v1/mesh/peer-links",
  "GET /v1/mesh/peer-mirror",
  "GET /v1/mesh/provider-quotas",
  "GET /v1/mesh/skills",
  "GET /v1/mesh/snapshot",
  "GET /v1/mesh/tail/recent",
  "GET /v1/message-reactions",
  "GET /v1/messages",
  "GET /v1/messages/:id",
  "GET /v1/missions/:id/log",
  "GET /v1/node",
  "GET /v1/notification-routing",
  "GET /v1/observed-sessions",
  "GET /v1/observed-sessions/brief",
  "GET /v1/observed-sessions/materials",
  "GET /v1/observed-sessions/radar",
  "GET /v1/observed-sessions/resolve",
  "GET /v1/observers",
  "GET /v1/pairing/sessions",
  "GET /v1/permissions/advise",
  "GET /v1/permissions/chains",
  "GET /v1/permissions/classifier",
  "GET /v1/permissions/history",
  "GET /v1/permissions/log",
  "GET /v1/permissions/mode",
  "GET /v1/permissions/rules",
  "GET /v1/permissions/rules/dry-run",
  "GET /v1/permissions/stats",
  "GET /v1/posts",
  "GET /v1/provider-quotas",
  "GET /v1/repo-diff/worktree",
  "GET /v1/repo-watch/snapshot",
  "GET /v1/repo-watch/warm",
  "GET /v1/request-receipts/:id",
  "GET /v1/roles/:id/stage",
  "GET /v1/roles/:id/wake",
  "GET /v1/roles/assignments",
  "GET /v1/roles/catalog",
  "GET /v1/roles/definitions",
  "GET /v1/roles/slots",
  "GET /v1/roster",
  "GET /v1/routines",
  "GET /v1/runtime-catalog",
  "GET /v1/scopes/match",
  "GET /v1/session-names",
  "GET /v1/sessions/:id/graph",
  "GET /v1/shares",
  "GET /v1/shows",
  "GET /v1/shows/:id",
  "GET /v1/shows/:id/bytes",
  "GET /v1/shows/capability",
  "GET /v1/shows/events",
  "GET /v1/skills",
  "GET /v1/supervision-handoff",
  "GET /v1/tail/discover",
  "GET /v1/tail/recent",
  "GET /v1/tail/stream",
  "GET /v1/tail/usage",
  "GET /v1/terminal-hosts/herdr/workspaces",
  "GET /v1/terminal-sessions",
  "GET /v1/thread-watches/:id/stream",
  "GET /v1/topology/snapshot",
  "GET /v1/trackers",
  "GET /v1/trackers/:id",
  "GET /v1/trust/enroll/sessions",
  "GET /v1/trust/enroll/status",
  "GET /v1/trust/peers",
  "GET /v1/web/status",
  "GET /v1/work/board",
  "GET /v1/work/lifecycles",
  "GET /v1/work/moves",
  "GET /v1/work/runs",
  "GET /v1/work/sweeps",
  "GET /v1/workspace/status",
  "GET /v1/workspace/suggestions",
  "GET /v1/worktrees/retirement",
  "OPTIONS /v1/web/restart",
  "OPTIONS /v1/web/start",
  "OPTIONS /v1/web/status",
  "PATCH /v1/aliases/:id",
  "PATCH /v1/hub/computer-policy",
  "PATCH /v1/hub/notifications/prefs",
  "PATCH /v1/machines/:id",
  "POST /a2a",
  "POST /v1/a2a/agents/:id/rpc",
  "POST /v1/a2a/approvals/:id/decide",
  "POST /v1/a2a/rpc",
  "POST /v1/access/admin",
  "POST /v1/access/policy",
  "POST /v1/access/rpc",
  "POST /v1/access/turn",
  "POST /v1/actors",
  "POST /v1/agent-cards",
  "POST /v1/agents",
  "POST /v1/agents/:id/threading",
  "POST /v1/aliases",
  "POST /v1/aliases/resolve",
  "POST /v1/announce",
  "POST /v1/approvals/remote/decide",
  "POST /v1/attachments/read",
  "POST /v1/bindings",
  "POST /v1/board/claim",
  "POST /v1/board/messages",
  "POST /v1/board/provider",
  "POST /v1/board/settle",
  "POST /v1/board/tasks",
  "POST /v1/budget/usage",
  "POST /v1/collaboration/events",
  "POST /v1/collaboration/records",
  "POST /v1/collaboration/records/:id/invoke",
  "POST /v1/commands",
  "POST /v1/conversations",
  "POST /v1/conversations/:id/archive",
  "POST /v1/conversations/:id/corrections",
  "POST /v1/conversations/:id/pins",
  "POST /v1/conversations/:id/questions/:id/respond",
  "POST /v1/conversations/:id/read-cursors",
  "POST /v1/conversations/:id/threading",
  "POST /v1/conversations/:id/title",
  "POST /v1/decisions/answer",
  "POST /v1/deliver",
  "POST /v1/deliveries/claim",
  "POST /v1/deliveries/status",
  "POST /v1/delivery-attempts",
  "POST /v1/derived",
  "POST /v1/desk/callout",
  "POST /v1/desk/loose-end",
  "POST /v1/diagnostics/reports/collect",
  "POST /v1/diagnostics/reports/upload",
  "POST /v1/durable-actions",
  "POST /v1/durable-actions/:id/heartbeat",
  "POST /v1/endpoints",
  "POST /v1/execute",
  "POST /v1/external-sessions/ack",
  "POST /v1/external-sessions/attach",
  "POST /v1/external-sessions/get",
  "POST /v1/external-sessions/poll",
  "POST /v1/external-sessions/reply",
  "POST /v1/flights",
  "POST /v1/flights/:id/cancel",
  "POST /v1/flights/:id/steer",
  "POST /v1/guest-grants",
  "POST /v1/guest-grants/revoke",
  "POST /v1/guest/asks",
  "POST /v1/guest/sessions/ack",
  "POST /v1/guest/sessions/attach",
  "POST /v1/guest/sessions/get",
  "POST /v1/guest/sessions/poll",
  "POST /v1/guest/sessions/reply",
  "POST /v1/harnesses/login/:id/callback",
  "POST /v1/harnesses/login/:id/cancel",
  "POST /v1/harnesses/login/start",
  "POST /v1/hooks/apply",
  "POST /v1/hooks/remove",
  "POST /v1/host-agent/computer/activate",
  "POST /v1/host-agent/computer/allowances/remove",
  "POST /v1/host-agent/computer/allowances/remove-all",
  "POST /v1/host-agent/computer/allowances/show",
  "POST /v1/host-agent/computer/browser-lease/acquire",
  "POST /v1/host-agent/computer/browser-lease/note",
  "POST /v1/host-agent/computer/browser-lease/release",
  "POST /v1/host-agent/computer/click",
  "POST /v1/host-agent/computer/drag",
  "POST /v1/host-agent/computer/drive/begin",
  "POST /v1/host-agent/computer/drive/release",
  "POST /v1/host-agent/computer/drive/touch",
  "POST /v1/host-agent/computer/inspect",
  "POST /v1/host-agent/computer/key",
  "POST /v1/host-agent/computer/launch",
  "POST /v1/host-agent/computer/ocr",
  "POST /v1/host-agent/computer/press",
  "POST /v1/host-agent/computer/record/stop",
  "POST /v1/host-agent/computer/screen/close",
  "POST /v1/host-agent/computer/screen/focus",
  "POST /v1/host-agent/computer/screen/open",
  "POST /v1/host-agent/computer/screen/pip",
  "POST /v1/host-agent/computer/screen/place",
  "POST /v1/host-agent/computer/screen/record/start",
  "POST /v1/host-agent/computer/screen/record/stop",
  "POST /v1/host-agent/computer/screen/share",
  "POST /v1/host-agent/computer/screen/snapshot",
  "POST /v1/host-agent/computer/screen/status",
  "POST /v1/host-agent/computer/screenshot",
  "POST /v1/host-agent/computer/scroll",
  "POST /v1/host-agent/computer/set-value",
  "POST /v1/host-agent/computer/start",
  "POST /v1/host-agent/computer/text",
  "POST /v1/host-agent/computer/window/frame",
  "POST /v1/host-agent/computer/window/set-frame",
  "POST /v1/host-agent/computer/windows/list",
  "POST /v1/host-agent/computer/windows/order",
  "POST /v1/host-agent/computer/wm/arrange",
  "POST /v1/host-agent/computer/wm/stage",
  "POST /v1/host-agent/computer/wm/undo",
  "POST /v1/host-agent/terminals/focus",
  "POST /v1/hosts/computer/rpc",
  "POST /v1/hosts/web-request",
  "POST /v1/hub/access/evaluate",
  "POST /v1/hub/computer-policy/evaluate",
  "POST /v1/hub/proposals",
  "POST /v1/hub/proposals/:id/approve",
  "POST /v1/hub/proposals/:id/decline",
  "POST /v1/inbox/ack",
  "POST /v1/inbox/claim",
  "POST /v1/inbox/nack",
  "POST /v1/integrations/rex/start",
  "POST /v1/integrations/rex/status",
  "POST /v1/integrations/setup",
  "POST /v1/integrations/vercel-board/claim",
  "POST /v1/integrations/vercel-board/connect",
  "POST /v1/integrations/vercel-board/dispatcher",
  "POST /v1/integrations/vercel-board/dispatcher/run",
  "POST /v1/integrations/vercel-board/follow",
  "POST /v1/integrations/vercel-board/lead",
  "POST /v1/integrations/vercel-board/plan",
  "POST /v1/integrations/vercel-board/promote",
  "POST /v1/integrations/vercel-board/roles",
  "POST /v1/invocations",
  "POST /v1/lifecycle/raw",
  "POST /v1/local-sessions/attach",
  "POST /v1/local-sessions/detach",
  "POST /v1/local-sessions/ensure",
  "POST /v1/machines/scan",
  "POST /v1/manual-review/board-accept",
  "POST /v1/manual-review/board-preview",
  "POST /v1/manual-review/board-routines",
  "POST /v1/manual-review/board-runs",
  "POST /v1/manual-review/dispatches",
  "POST /v1/manual-review/occurrences",
  "POST /v1/mcp-events",
  "POST /v1/mesh/aliases/resolve",
  "POST /v1/mesh/approvals/config",
  "POST /v1/mesh/approvals/decide",
  "POST /v1/mesh/bind",
  "POST /v1/mesh/bridge/config",
  "POST /v1/mesh/bridge/control",
  "POST /v1/mesh/bridge/feedback/collect",
  "POST /v1/mesh/bridge/feedback/upload",
  "POST /v1/mesh/bridge/inventory",
  "POST /v1/mesh/collaboration/events",
  "POST /v1/mesh/collaboration/records",
  "POST /v1/mesh/computer/rpc",
  "POST /v1/mesh/discover",
  "POST /v1/mesh/flights",
  "POST /v1/mesh/flights/:id/cancel",
  "POST /v1/mesh/flights/:id/steer",
  "POST /v1/mesh/harnesses/login/:id/callback",
  "POST /v1/mesh/harnesses/login/:id/cancel",
  "POST /v1/mesh/harnesses/login/start",
  "POST /v1/mesh/invocations",
  "POST /v1/mesh/messages",
  "POST /v1/mesh/ping",
  "POST /v1/mesh/sessions/:id/interrupt",
  "POST /v1/mesh/sessions/:id/steer",
  "POST /v1/mesh/sessions/start",
  "POST /v1/mesh/sessions/wake",
  "POST /v1/mesh/tasks/ask",
  "POST /v1/mesh/tasks/reply",
  "POST /v1/mesh/web-request",
  "POST /v1/message-reactions",
  "POST /v1/message-reactions/remove",
  "POST /v1/messages",
  "POST /v1/messages/reply",
  "POST /v1/messages/with-attachments",
  "POST /v1/missions/:id/log",
  "POST /v1/native-session-attention",
  "POST /v1/nodes",
  "POST /v1/observers/reconcile",
  "POST /v1/operator-requests/dismiss",
  "POST /v1/operator/notify-with-attachment",
  "POST /v1/pairing/attach",
  "POST /v1/pairing/detach",
  "POST /v1/permissions/chains",
  "POST /v1/permissions/chains/:id/revoke",
  "POST /v1/permissions/chains/:id/stop",
  "POST /v1/permissions/classifier",
  "POST /v1/permissions/classifier/test",
  "POST /v1/permissions/decide",
  "POST /v1/permissions/history/rule",
  "POST /v1/permissions/hold",
  "POST /v1/permissions/mode",
  "POST /v1/permissions/native",
  "POST /v1/permissions/native/output",
  "POST /v1/permissions/native/wait",
  "POST /v1/permissions/rules",
  "POST /v1/posts",
  "POST /v1/rendezvous/match",
  "POST /v1/repo-watch/warm",
  "POST /v1/request-receipts/:id/close-unaccepted",
  "POST /v1/roles/:id/materialize",
  "POST /v1/roles/:id/memory",
  "POST /v1/roles/:id/publish",
  "POST /v1/roles/:id/seen",
  "POST /v1/roles/assignments",
  "POST /v1/roles/assignments/:id/revoke",
  "POST /v1/roles/slots/:id",
  "POST /v1/roles/slots/:id/pass",
  "POST /v1/roster/import",
  "POST /v1/roster/projects/code",
  "POST /v1/roster/resolve",
  "POST /v1/routines",
  "POST /v1/routines/:id/cancel",
  "POST /v1/session-names",
  "POST /v1/sessions/:id/interrupt",
  "POST /v1/sessions/:id/steer",
  "POST /v1/shares",
  "POST /v1/shares/evaluate",
  "POST /v1/shares/revoke",
  "POST /v1/shows",
  "POST /v1/skills/run",
  "POST /v1/surfaces/deck",
  "POST /v1/tasks/notify",
  "POST /v1/tasks/ready/decide",
  "POST /v1/terminal-sessions/intake",
  "POST /v1/thread-watches/close",
  "POST /v1/thread-watches/open",
  "POST /v1/thread-watches/renew",
  "POST /v1/topology/nudge",
  "POST /v1/trackers",
  "POST /v1/trackers/:id/cancel",
  "POST /v1/trust/enroll/approve",
  "POST /v1/trust/enroll/begin",
  "POST /v1/trust/enroll/reject",
  "POST /v1/trust/enroll/reveal",
  "POST /v1/trust/grant",
  "POST /v1/trust/restore",
  "POST /v1/trust/revoke",
  "POST /v1/web/restart",
  "POST /v1/web/start",
  "POST /v1/work/checkpoint",
  "POST /v1/work/claim",
  "POST /v1/work/lifecycles",
  "POST /v1/work/move",
  "POST /v1/work/plan",
  "POST /v1/work/retry",
  "POST /v1/work/review",
  "POST /v1/work/start",
  "POST /v1/work/sweeps",
  "POST /v1/work/update",
  "POST /v1/workspace/ingest",
  "POST /v1/worktrees/retirement/sweep",
];

function liveRouteInventory(): string[] {
  return delegatedRouteInventory(file => readFileSync(join(import.meta.dir, file), "utf8")).routes;
}

describe("broker HTTP route inventory", () => {
  test("does not define duplicate exact literal method/path branches", () => {
    const byRoute = new Map<string, LiteralRouteBranch[]>();

    for (const branch of literalRouteBranches(brokerHttpRouterSource())) {
      const key = `${branch.method} ${branch.path}`;
      byRoute.set(key, [...(byRoute.get(key) ?? []), branch]);
    }

    const duplicates = [...byRoute.entries()]
      .filter(([, branches]) => branches.length > 1)
      .map(([route, branches]) => `${route} at lines ${branches.map((branch) => branch.line).join(", ")}`);

    expect(duplicates).toEqual([]);
  });

  test("checked-in inventory stays sorted for readable diffs", () => {
    expect(expectedRouteInventory).toEqual([...expectedRouteInventory].sort());
  });

  test("matches the checked-in route inventory snapshot", () => {
    expect(liveRouteInventory()).toEqual(expectedRouteInventory);
  });

  test("follows every current delegated HTTP handler without a manually maintained source list", () => {
    const { sources } = delegatedRouteInventory(routerSource);
    for (const file of [
      "broker-shows-http.ts", "broker-attachments-http.ts",
      "broker-access-http-routes.ts",
      "broker-mcp-event-routes.ts", "broker-guest-http-routes.ts",
      "broker-http-entity-write-routes.ts", "mesh-approvals.ts",
    ]) expect(sources.has(file), file).toBe(true);
  });

  test("a new unregistered route in any delegated handler fails both inventory gates", () => {
    const { sources } = delegatedRouteInventory(routerSource);
    const matrix = meshRouteMatrixEntries();
    for (const file of sources.keys()) {
      if (file === "broker-http-router.ts") continue;
      const route = "POST /v1/inventory-unregistered-probe";
      const mutated = delegatedRouteInventory(name => routerSource(name) + (name === file
        ? '\nif (request.method === "POST" && url.pathname === "/v1/inventory-unregistered-probe") return true;'
        : "")).routes;
      expect(mutated, file).toContain(route);
      expect(() => expect(mutated).toEqual(expectedRouteInventory), file).toThrow();
      expect(mutated.filter(entry => !(entry in matrix)), file).toEqual([route]);
    }
  });

  test("binds enrolled mesh requests to the trusted records for each peer URL", () => {
    const daemon = routerSource("broker-daemon.ts");
    expect(daemon).toContain("trustedPeers: (baseUrl) => trustedPeersForBrokerBaseUrl(baseUrl)");
    expect(daemon).toContain("onConflictResolved: holdStalePeerKeys");
  });

  test("every scoutBrokerPaths entry points at a live route", () => {
    const livePaths = new Set(
      liveRouteInventory().map((route) => route.split(" ")[1]),
    );
    const clientPaths = [scoutBrokerPaths.health, ...Object.values(scoutBrokerPaths.v1)];

    const dead = clientPaths.filter((path) => !livePaths.has(path));
    expect(dead).toEqual([]);
  });

  // Mesh trust cone §4 (deny by default): a route without a declared tier in
  // mesh-route-matrix.ts fails here, so new routes are authenticated by
  // construction. Matrix entries map 1:1 to live routes; the only exemption
  // is the /trpc WebSocket upgrade, which bypasses the HTTP router and is
  // gated at the server upgrade edge instead.
  test("every live route has a mesh route matrix tier, and the matrix has no dead entries", () => {
    const matrix = meshRouteMatrixEntries();
    const live = liveRouteInventory();

    const missing = live.filter((route) => !(route in matrix));
    expect(missing).toEqual([]);

    const dead = Object.keys(matrix).filter(
      (route) => route !== TRPC_UPGRADE_ROUTE && !live.includes(route),
    );
    expect(dead).toEqual([]);

    // exactly one tier per route, always a known tier
    for (const [route, tier] of Object.entries(matrix)) {
      expect(MESH_ROUTE_TIERS, route).toContain(tier);
    }
    expect(Object.keys(matrix)).toHaveLength(live.length + 1);
  });
});
