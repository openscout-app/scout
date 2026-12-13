import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const harness = z.enum(["claude", "antigravity"]);
const computerCapability = z.enum(["agent_screen", "live_desktop"]);
const computerPolicyRule = z.object({
  agent: z.string().min(1).max(256),
  effect: z.enum(["allow", "deny"]),
  capabilities: z.array(computerCapability).min(1).max(2),
}).strict();
const change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("hook-repair"), harness }).strict(),
  z.object({
    kind: z.literal("computer-policy"),
    reset: z.boolean().optional(),
    localDefaults: z.array(computerCapability).max(2).optional(),
    rules: z.array(computerPolicyRule).max(128).optional(),
    upsertRule: computerPolicyRule.optional(),
    removeAgent: z.string().min(1).max(256).optional(),
  }).strict(),
  z.object({
    kind: z.literal("notifications"),
    patch: z.object({
      quietHours: z.object({ start: z.string(), end: z.string() }).nullable().optional(),
      pushLevel: z.enum(["off", "mentions", "all"]).optional(),
      mutedChannels: z.array(z.string()).optional(),
      mutedDevices: z.array(z.string()).optional(),
      desktopBanners: z.boolean().optional(),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("access-rule"), list: z.enum(["deny", "ask", "allow"]), rule: z.string(),
    replace: z.string().nullable().optional().describe("Omit to add; give the old rule to edit; use null to remove the named rule."),
  }).strict(),
  z.object({
    kind: z.literal("principal-policy"),
    selector: z.record(z.string(), z.union([z.string(), z.number()])).describe("ScoutPrincipal kind and literal identity fields to match."),
    rules: z.array(z.object({
      effect: z.enum(["allow", "deny"]), actions: z.array(z.string()).min(1),
      hosts: z.array(z.string()).optional(), domains: z.array(z.string()).optional(),
      repos: z.array(z.string()).optional(), resourceIds: z.array(z.string()).optional(),
    }).strict()).max(64).nullable().describe("Empty rules deny all. Null removes the policy upon approval."),
  }).strict(),
  z.object({ kind: z.literal("host-enroll"), enrollmentId: z.string().min(1).max(128), tier: z.enum(["observe", "control"]) }).strict(),
  z.object({ kind: z.literal("host-revoke"), keyId: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({
    kind: z.literal("guest-revoke"),
    grantId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
    requestId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  }).strict().refine(
    (value) => Boolean(value.grantId) !== Boolean(value.requestId),
    { message: "Provide exactly one of grantId or requestId" },
  ),
]);

export function registerOperatorHubTools(server: McpServer, request: (path: string, init?: RequestInit) => Promise<unknown>): void {
  const result = async (path: string, body?: object) => {
    const payload = await request(path, {
      signal: AbortSignal.timeout(15_000),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
  };
  const annotations = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool("connections_status", {
    title: "Read Scout Connections status",
    description: "Inspect this machine's identity and transport readiness, known machines, connected assistants with targets/expiry/last contact, pending access proposals, and optional advanced networking status.",
    inputSchema: z.object({}).strict(),
    annotations,
  }, () => result("/v1/connections"));
  server.registerTool("hub_status", {
    title: "Read Scout Hub status",
    description: "Inspect local notification preferences, hook health, mesh hosts, access rules and pending proposals.",
    inputSchema: z.object({}).strict(),
    annotations,
  }, () => result("/v1/hub/status"));
  server.registerTool("hub_hooks_preview", {
    title: "Preview Scout hook repair",
    description: "Preview a local harness hook repair without changing settings or creating a proposal.",
    inputSchema: z.object({ harness }).strict(),
    annotations,
  }, (input) => result("/v1/hub/proposals", { change: { kind: "hook-repair", ...input }, rationale: "Preview hook repair", dryRun: true }));
  server.registerTool("hub_propose_change", {
    title: "Propose a Scout Hub change",
    description: "Queue an operator decision with a dry-run preview. Never applies a change. Use dryRun to preview without queuing. Repeat identical arguments to retrieve the same proposal; use a new requestId to resubmit after state has changed.",
    inputSchema: z.object({ change, rationale: z.string().min(1).max(2048), requestId: z.string().max(128).optional(), dryRun: z.boolean().optional() }).strict(),
    annotations: { ...annotations, readOnlyHint: false },
  }, (input) => result("/v1/hub/proposals", input));
}
