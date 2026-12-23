import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { meshBridgeTokenFilePath } from "../../lib/core/mesh/bridge-config.ts";
import {
  A2A_ADMIN_INVITES_PATH,
  A2A_ADMIN_REVOCATIONS_PATH,
  A2A_ADMIN_TARGETS_PATH,
  A2A_ADMIN_TEAMS_PATH,
  A2A_GRANT_ACTIONS,
  A2A_INVITE_REDEEM_PATH,
  a2aAdminInvitePath,
  a2aAdminTargetGrantPrincipalPath,
  a2aAdminTargetGrantsPath,
  a2aAdminTargetPath,
  a2aAdminTeamMemberPrincipalPath,
  a2aAdminTeamMembersPath,
  a2aAdminTeamPath,
  buildCanonicalWorkloadA2AUrl,
  buildScopedA2AUrl,
  isEdgeRoutableScope,
  isValidA2AGrantAction,
  isValidA2APeerInviteToken,
  isValidWorkloadId,
  validateAgentExposurePolicy,
  type A2AApprovalDecideResponse,
  type A2APendingApprovalRecord,
  type A2AAdminGrantUpsertRequest,
  type A2AAdminRevocationRequest,
  type A2AAdminTargetUpsertRequest,
  type A2AAdminTeamMemberUpsertRequest,
  type A2AGrantAction,
  type A2APeerInviteCreateRequest,
  type A2APeerInviteCreateResponse,
  type A2APeerInviteRecord,
  type A2APeerInviteRedeemRequest,
  type A2APeerInviteRedeemResponse,
  type AgentCardVisibility,
  type AgentExecutionPosture,
  type AgentExposurePolicy,
  type AgentExposureScope,
  type AgentOfflineQueueMode,
} from "@openscout/protocol";
import {
  getA2AExposureByWorkloadId,
  getA2AExposureRecord,
  isMeshBridgeCredentialAudience,
  meshBridgeCredentialSource,
  readA2AExposureStore,
  removeA2AExposurePolicy,
  resolveOpenScoutSupportPaths,
  resolveOrCreateAgentWorkloadId,
  upsertA2AExposurePolicy,
  type A2AExposureStoreOptions,
  type MeshBridgeCredential,
  type WorkloadSigningKeyStoreOptions,
} from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const ADDRESS_USAGE = [
  "Usage: scout address <subcommand> [options]",
  "",
  "Manage scoped A2A 1.0 addresses (https://a2a.openscout.app) and access policies.",
  "",
  "Subcommands:",
  "  <agent> [--json]                                Inspect a local exposure without publishing",
  "  approvals [--status pending|approved|denied|expired|all] [--json]  Local queue (default pending)",
  "  approve <approval-id> [--note <text>] [--json]",
  "  deny <approval-id> [--note <text>] [--json]",
  "  Decisions require a local operator-authenticated broker request (OPENSCOUT_ATTRIBUTION_KEY_FILE).",
  "  approve-on-effect gates task dispatch before execution until a local operator approves.",
  "  --control-url <url> overrides the edge control API for edge operations only.",
  "  list [--remote] [--json]                        List local (and optionally remote) A2A addresses",
  "  set <agent> --scope <machine|owner|team|global> Set an agent's scoped address and sync to the edge",
  "      [--team <slug>] [--owner <handle>] [--node <slug>] [--slug <slug>]",
  "      [--posture <read-only|approve-on-effect|sandboxed|auto>]",
  "      [--card <private|members|public>] [--offline-queue <hub|reject>]",
  "      [--issuer <url>]... [--subject <sub>]... [--max-ttl <seconds>]",
  "      [--name <display>] [--description <text>] [--local-only] [--dry-run] [--json]",
  "  unlist <agent|wl_...> [--local-only] [--dry-run] [--json]",
  "                                                  Unlist from a2a.openscout.app and return to machine scope (alias: revoke)",
  "  grant <agent|wl_...> --principal <id> [--actions discover,request,read-own] [--expires-at <iso>] [--dry-run] [--json]",
  "  ungrant <agent|wl_...> --principal <id> [--dry-run] [--json]",
  "  team list [--json]",
  "  team create <team-slug> --name <display-name> [--dry-run] [--json]",
  "  team disable <team-slug> [--dry-run] [--json]",
  "  team add-member <team-slug> --principal <id> [--role owner|admin|member] [--actions ...] [--dry-run] [--json]",
  "  team remove-member <team-slug> --principal <id> [--dry-run] [--json]",
  "  invite create <agent|wl_...> [--actions discover,request,read-own] [--max-uses <n>] [--expires-at <iso>] [--grant-expires-at <iso>] [--note <text>] [--dry-run] [--json]",
  "  invite list [--workload <agent|wl_...>] [--json]",
  "  invite revoke <invite-id> [--dry-run] [--json]",
  "  invite redeem [--token-file <path> | OPENSCOUT_A2A_INVITE_TOKEN in environment] [--dry-run] [--principal <id>] [--issuer <url>] [--subject <sub>] [--json]",
  "  Owner: invite create, then share the token privately. Peer: invite redeem, then",
  "  scout ask <url> --a2a-issuer <url> \"message\" (or set OPENSCOUT_A2A_ISSUER).",
  "  revoke-subject --issuer <url> --subject <sub> [--reason <text>] [--dry-run] [--json]",
  "",
  "Shorthand: `scout address <agent> --scope ...` is equivalent to `scout address set <agent> --scope ...`.",
].join("\n");

const RESERVED_SUBCOMMANDS = new Set([
  "list",
  "set",
  "unlist",
  "revoke",
  "grant",
  "ungrant",
  "team",
  "invite",
  "revoke-subject",
  "help",
]);

export interface AddressCommandDeps {
  brokerRequest?: typeof requestScoutBrokerJson;
  storeOptions?: A2AExposureStoreOptions;
  workloadOptions?: WorkloadSigningKeyStoreOptions;
  hostCredential?: () => Promise<MeshBridgeCredential | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
}

function defaultCardVisibilityForScope(scope: AgentExposureScope): AgentCardVisibility {
  if (scope === "team") return "members";
  return "private";
}

function defaultOfflineQueueForScope(scope: AgentExposureScope): AgentOfflineQueueMode {
  return scope === "machine" ? "reject" : "hub";
}

function parseActionsCsv(raw: string | undefined): A2AGrantAction[] {
  if (!raw?.trim()) return [...A2A_GRANT_ACTIONS];
  const parts = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new ScoutCliError(`--actions must list one or more of: ${A2A_GRANT_ACTIONS.join(", ")}`);
  }
  const unique: A2AGrantAction[] = [];
  for (const part of parts) {
    if (!isValidA2AGrantAction(part)) {
      throw new ScoutCliError(`Invalid action '${part}'. Expected one of: ${A2A_GRANT_ACTIONS.join(", ")}`);
    }
    if (!unique.includes(part)) unique.push(part);
  }
  return unique;
}

async function resolveControlPlane(
  ctx: ScoutCommandContext,
  deps: AddressCommandDeps,
  explicitOrigin?: string,
  hintOptions: { localOnly?: boolean; dryRun?: boolean } = {},
): Promise<{ origin: string; token: string }> {
  const supportDirectory = deps.storeOptions?.supportDirectory
    ?? resolveOpenScoutSupportPaths().supportDirectory;
  const credential = deps.hostCredential
    ? await deps.hostCredential()
    : await meshBridgeCredentialSource({ supportDirectory })();
  if (!credential?.token?.trim()) {
    const alternatives: string[] = [];
    if (hintOptions.localOnly) alternatives.push("`--local-only`");
    if (hintOptions.dryRun) alternatives.push("`--dry-run`");
    const suffix = alternatives.length > 0 ? ` (or pass ${alternatives.join(" / ")})` : "";
    const platform = deps.platform ?? process.platform;
    const tokenFilePath = meshBridgeTokenFilePath(supportDirectory);
    const setupStep = platform === "darwin"
      ? "Run `scout mesh bridge connect` first"
      : platform === "linux"
        ? `On Linux, write the host bridge credential (relay infra token) to a mode-0600 bridge token file at ${tokenFilePath} (see \`scout mesh bridge --help\`) first`
        : `Write the host bridge credential (relay infra token) to a mode-0600 bridge token file at ${tokenFilePath} (see \`scout mesh bridge --help\`) first`;
    throw new ScoutCliError(
      `No approved host bridge credential found. ${setupStep}${suffix}.`,
    );
  }
  const rawOrigin =
    explicitOrigin?.trim()
    || ctx.env.OPENSCOUT_A2A_CONTROL_URL?.trim()
    || credential.relayOrigin;
  let parsedOrigin: URL;
  let parsedRelay: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
    parsedRelay = new URL(credential.relayOrigin);
    if (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "") {
      throw new ScoutCliError(`Control origin '${rawOrigin}' must be a canonical origin without a path.`);
    }
    if (!isMeshBridgeCredentialAudience(parsedRelay, parsedOrigin)) {
      throw new ScoutCliError(
        `Control origin '${parsedOrigin.origin}' is outside your host bridge credential's approved audience ('${parsedRelay.origin}').`,
      );
    }
  } catch (error) {
    if (error instanceof ScoutCliError) throw error;
    throw new ScoutCliError(`Invalid control origin '${rawOrigin}'.`);
  }
  return { origin: parsedOrigin.origin, token: credential.token };
}

async function callControlApi<T = Record<string, unknown>>(
  endpoint: { origin: string; token: string },
  method: "GET" | "PUT" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const response = await fetchImpl(`${endpoint.origin}${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${endpoint.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (!response.ok) {
    const detail = typeof parsed.error === "string"
      ? `${parsed.error}${typeof parsed.detail === "string" ? `: ${parsed.detail}` : ""}`
      : `HTTP ${response.status}`;
    throw new ScoutCliError(`Edge control API rejected ${method} ${path}: ${detail}`);
  }
  return parsed as T;
}

function resolveWorkloadIdForTargetArg(
  target: string,
  storeOptions?: A2AExposureStoreOptions,
): { workloadId: string; agentId?: string } {
  const trimmed = target.trim();
  if (!trimmed) throw new ScoutCliError("An agent id or wl_... workload id is required.");
  if (isValidWorkloadId(trimmed)) {
    const local = getA2AExposureByWorkloadId(trimmed, storeOptions);
    return { workloadId: trimmed, ...(local ? { agentId: local.agentId } : {}) };
  }
  const local = getA2AExposureRecord(trimmed, storeOptions);
  if (!local) {
    throw new ScoutCliError(`No local A2A address found for agent '${trimmed}'. Pass a wl_... workload id or list the agent first.`);
  }
  return { workloadId: local.policy.workloadId, agentId: local.agentId };
}

function assertLoopbackBrokerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ScoutCliError("Refusing local A2A approval request: invalid local broker URL.");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  if (
    parsed.protocol !== "http:"
    || !isLoopback
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || (parsed.pathname && parsed.pathname !== "/")
  ) {
    throw new ScoutCliError(
      `Refusing local A2A approval request to non-loopback broker URL (${parsed.origin}). A2A approvals are machine-local only.`,
    );
  }
  return parsed.origin;
}

export async function runAddressCommand(
  ctx: ScoutCommandContext,
  args: string[],
  deps: AddressCommandDeps = {},
): Promise<void> {
  const first = args[0];
  if (!first || first === "--help" || first === "-h" || first === "help") {
    ctx.output.writeText(ADDRESS_USAGE);
    return;
  }

  if (first === "approvals" || first === "approve" || first === "deny") {
    const { values, positionals } = parseArgs({
      args: args.slice(1), allowPositionals: true,
      options: { status: { type: "string" }, note: { type: "string" }, json: { type: "boolean" },
        help: { type: "boolean", short: "h" } },
    });
    if (values.help) { ctx.output.writeText(ADDRESS_USAGE); return; }
    const request = deps.brokerRequest ?? requestScoutBrokerJson;
    const base = assertLoopbackBrokerUrl(ctx.env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl());
    const path = "/v1/a2a/approvals";
    if (first === "approvals") {
      const status = values.status ?? "pending";
      if (positionals.length || values.note !== undefined || !["pending", "approved", "denied", "expired", "all"].includes(status)) {
        throw new ScoutCliError("Usage: scout address approvals [--status pending|approved|denied|expired|all]");
      }
      const result = await request<{ approvals: A2APendingApprovalRecord[] }>(base, path + "?status=" + status, {
        redirect: "error",
      });
      ctx.output.writeValue(result, ({ approvals }) => approvals.map(row =>
        `${row.approvalId} [${row.status}] ${row.callerPrincipalId} -> ${row.agentId} (expires ${row.expiresAt})
  Untrusted request: ${JSON.stringify(row.text)}`,
      ).join("\n") || "No matching A2A approvals.");
      return;
    }
    const id = positionals[0]?.trim();
    if (!id || id === "." || id === ".." || positionals.length !== 1 || values.status !== undefined) {
      throw new ScoutCliError(`Usage: scout address ${first} <approval-id> [--note <text>]`);
    }
    const result = await request<A2AApprovalDecideResponse>(base, path + "/" + encodeURIComponent(id) + "/decide", {
      method: "POST", body: { decision: first, note: values.note }, redirect: "error",
    });
    ctx.output.writeValue(result, ({ approval }) => `${approval.approvalId} [${approval.status}]`);
    return;
  }

  // Shorthand: `scout address <agent> --scope ...` -> `scout address set <agent> --scope ...`
  const sub = RESERVED_SUBCOMMANDS.has(first) ? first : "set";
  const subArgs = RESERVED_SUBCOMMANDS.has(first) ? args.slice(1) : args;
  const fetchImpl = deps.fetchImpl ?? fetch;

  if (sub === "list") {
    const { values } = parseArgs({
      args: subArgs,
      options: {
        remote: { type: "boolean" },
        "control-url": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout address list [--remote] [--control-url <url>] [--json]");
      return;
    }
    const local = Object.values(readA2AExposureStore(deps.storeOptions)).map((record) => ({
      agentId: record.agentId,
      workloadId: record.policy.workloadId,
      scope: record.policy.scope,
      posture: record.policy.posture,
      cardVisibility: record.policy.cardVisibility,
      offlineQueue: record.policy.offlineQueue,
      canonicalUrl: buildScopedA2AUrl(record.policy),
      workloadUrl: isEdgeRoutableScope(record.policy.scope)
        ? buildCanonicalWorkloadA2AUrl(record.policy.workloadId)
        : null,
      updatedAt: record.updatedAt,
    }));

    let remote: unknown = undefined;
    if (values.remote) {
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"]);
      remote = await callControlApi(endpoint, "GET", A2A_ADMIN_TARGETS_PATH, undefined, fetchImpl);
    }

    const payload = values.remote ? { local, remote } : { local };
    ctx.output.writeValue(payload, () => {
      if (local.length === 0 && !values.remote) {
        return "No local A2A addresses configured. Every agent defaults to machine-only scope.";
      }
      const lines = local.map((item) =>
        `${item.agentId}  [${item.scope} · ${item.posture}]  ${item.canonicalUrl ?? "(machine-only)"}  (${item.workloadId})`,
      );
      if (values.remote && remote && typeof remote === "object" && "targets" in remote) {
        const targets = (remote as { targets?: Array<Record<string, unknown>> }).targets ?? [];
        lines.push("", `Remote edge targets (${targets.length}):`);
        for (const t of targets) {
          lines.push(`  ${String(t.agentId ?? t.workloadId)}  [${String(t.scope)} · ${String(t.posture)}]  ${String(t.canonicalUrl ?? t.workloadUrl)}  grants=${String(t.activeGrantCount ?? 0)} queued=${String(t.queuedTaskCount ?? 0)}`);
        }
      }
      return lines.join("\n");
    });
    return;
  }

  if (sub === "set") {
    const { values, positionals } = parseArgs({
      args: subArgs,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        scope: { type: "string" },
        team: { type: "string" },
        owner: { type: "string" },
        node: { type: "string" },
        slug: { type: "string" },
        posture: { type: "string" },
        card: { type: "string" },
        "offline-queue": { type: "string" },
        issuer: { type: "string", multiple: true },
        subject: { type: "string", multiple: true },
        "max-ttl": { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        "control-url": { type: "string" },
        "local-only": { type: "boolean" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      ctx.output.writeText(ADDRESS_USAGE);
      return;
    }
    const agentId = positionals[0]?.trim();
    if (!agentId || positionals.length !== 1) {
      throw new ScoutCliError("Usage: scout address set <agent> --scope <machine|owner|team|global> [options]");
    }
    const existing = getA2AExposureRecord(agentId, deps.storeOptions);
    if (first !== "set" && values.scope === undefined) {
      if (Object.keys(values).some(key => key !== "json")) {
        throw new ScoutCliError("Use scout address set <agent> or specify --scope to change an exposure.");
      }
      if (!existing) throw new ScoutCliError("Unknown address subcommand or local agent. Run scout address list.");
      ctx.output.writeValue(existing, row =>
        `${row.agentId} [${row.policy.scope} · ${row.policy.posture}] ${buildScopedA2AUrl(row.policy) ?? "(machine-only)"} (${row.policy.workloadId})`);
      return;
    }
    const scope = (values.scope?.trim() ?? existing?.policy.scope) as AgentExposureScope | undefined;
    if (!scope) {
      throw new ScoutCliError("--scope is required (machine | owner | team | global).");
    }

    const workloadId = existing?.policy.workloadId
      ?? (values["dry-run"]
        ? "wl_00000000000000000000000000000000"
        : resolveOrCreateAgentWorkloadId(agentId, deps.workloadOptions).workloadId);

    const maxTaskTtlSeconds = values["max-ttl"] !== undefined
      ? Number.parseInt(values["max-ttl"], 10)
      : existing?.policy.maxTaskTtlSeconds;

    const policy: AgentExposurePolicy = {
      workloadId,
      scope,
      ...(values.team !== undefined ? { teamId: values.team.trim() } : existing?.policy.teamId && scope === "team" ? { teamId: existing.policy.teamId } : {}),
      ...(values.owner !== undefined ? { ownerHandle: values.owner.trim() } : existing?.policy.ownerHandle ? { ownerHandle: existing.policy.ownerHandle } : {}),
      ...(values.node !== undefined ? { node: values.node.trim() } : existing?.policy.node ? { node: existing.policy.node } : {}),
      slug: (values.slug?.trim() || existing?.policy.slug || agentId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")),
      cardVisibility: (values.card?.trim() as AgentCardVisibility | undefined)
        ?? (values.scope ? defaultCardVisibilityForScope(scope) : existing?.policy.cardVisibility)
        ?? defaultCardVisibilityForScope(scope),
      posture: (values.posture?.trim() as AgentExecutionPosture | undefined)
        ?? existing?.policy.posture
        ?? "read-only",
      offlineQueue: (values["offline-queue"]?.trim() as AgentOfflineQueueMode | undefined)
        ?? (values.scope ? defaultOfflineQueueForScope(scope) : existing?.policy.offlineQueue)
        ?? defaultOfflineQueueForScope(scope),
      ...(values.issuer && values.issuer.length > 0
        ? { allowedIssuers: values.issuer }
        : existing?.policy.allowedIssuers ? { allowedIssuers: existing.policy.allowedIssuers } : {}),
      ...(values.subject && values.subject.length > 0
        ? { allowedSubjects: values.subject }
        : existing?.policy.allowedSubjects ? { allowedSubjects: existing.policy.allowedSubjects } : {}),
      ...(maxTaskTtlSeconds !== undefined ? { maxTaskTtlSeconds } : {}),
    };

    const validation = validateAgentExposurePolicy(policy);
    if (!validation.valid) {
      throw new ScoutCliError(`Invalid exposure policy: ${validation.errors.join("; ")}`);
    }

    const canonicalUrl = buildScopedA2AUrl(policy);
    const workloadUrl = isEdgeRoutableScope(policy.scope)
      ? buildCanonicalWorkloadA2AUrl(policy.workloadId)
      : null;

    if (values["dry-run"]) {
      const preview = {
        dryRun: true,
        agentId,
        policy,
        canonicalUrl,
        workloadUrl,
        edgeSync: values["local-only"]
          ? "skipped (--local-only)"
          : isEdgeRoutableScope(policy.scope) ? "upsert" : "revoke",
      };
      ctx.output.writeValue(preview, () => [
        `[dry-run] ${agentId} (${policy.workloadId})`,
        `  scope:       ${policy.scope}`,
        `  posture:     ${policy.posture}`,
        `  card:        ${policy.cardVisibility}`,
        `  queue:       ${policy.offlineQueue}`,
        `  url:         ${canonicalUrl ?? "(machine-only)"}`,
        ...(workloadUrl ? [`  workloadUrl: ${workloadUrl}`] : []),
        `  edgeSync:    ${preview.edgeSync}`,
      ].join("\n"));
      return;
    }

    // Sync remote control plane BEFORE persisting locally so failed edge writes never leave local/remote state diverged.
    let edgeResult: Record<string, unknown> | null = null;
    if (!values["local-only"]) {
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { localOnly: true, dryRun: true });
      if (isEdgeRoutableScope(policy.scope)) {
        const body: A2AAdminTargetUpsertRequest = {
          agentId,
          policy,
          card: {
            name: values.name?.trim() || agentId,
            ...(values.description?.trim() ? { description: values.description.trim() } : {}),
          },
        };
        edgeResult = await callControlApi(
          endpoint,
          "PUT",
          a2aAdminTargetPath(policy.workloadId),
          body,
          fetchImpl,
        );
      } else {
        edgeResult = await callControlApi(
          endpoint,
          "DELETE",
          a2aAdminTargetPath(policy.workloadId),
          undefined,
          fetchImpl,
        );
      }
    }

    const saved = upsertA2AExposurePolicy(agentId, policy, {
      ...deps.storeOptions,
      now: deps.now,
    });

    const output = {
      agentId: saved.agentId,
      policy: saved.policy,
      canonicalUrl,
      workloadUrl,
      synced: !values["local-only"],
      edge: edgeResult,
    };
    ctx.output.writeValue(output, () => [
      `Listed ${saved.agentId} (${saved.policy.workloadId})`,
      `  scope:   ${saved.policy.scope} · posture: ${saved.policy.posture} · card: ${saved.policy.cardVisibility}`,
      `  url:     ${canonicalUrl ?? "(machine-only)"}`,
      ...(workloadUrl ? [`  opaque:  ${workloadUrl}`] : []),
      `  edge:    ${values["local-only"] ? "local-only (not synced)" : "synced"}`,
    ].join("\n"));
    return;
  }

  if (sub === "unlist" || sub === "revoke") {
    const { values, positionals } = parseArgs({
      args: subArgs,
      allowPositionals: true,
      options: {
        "control-url": { type: "string" },
        "local-only": { type: "boolean" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help || !positionals[0]) {
      ctx.output.writeText("Usage: scout address unlist <agent|wl_...> [--local-only] [--dry-run] [--json]");
      return;
    }
    const target = resolveWorkloadIdForTargetArg(positionals[0], deps.storeOptions);
    if (values["dry-run"]) {
      ctx.output.writeValue({ dryRun: true, action: "unlist", ...target }, () =>
        `[dry-run] Would unlist ${target.agentId ?? target.workloadId} (${target.workloadId}) from a2a.openscout.app.`,
      );
      return;
    }
    let edge: Record<string, unknown> | null = null;
    if (!values["local-only"]) {
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { localOnly: true, dryRun: true });
      edge = await callControlApi(endpoint, "DELETE", a2aAdminTargetPath(target.workloadId), undefined, fetchImpl);
    }
    if (target.agentId) {
      removeA2AExposurePolicy(target.agentId, deps.storeOptions);
    }
    ctx.output.writeValue({ revoked: true, unlisted: true, ...target, edge }, () =>
      `Unlisted ${target.agentId ?? target.workloadId} (${target.workloadId}) from a2a.openscout.app.`,
    );
    return;
  }

  if (sub === "grant" || sub === "ungrant") {
    const { values, positionals } = parseArgs({
      args: subArgs,
      allowPositionals: true,
      options: {
        principal: { type: "string" },
        actions: { type: "string" },
        "expires-at": { type: "string" },
        "control-url": { type: "string" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help || !positionals[0]) {
      ctx.output.writeText(`Usage: scout address ${sub} <agent|wl_...> --principal <id> ${sub === "grant" ? "[--actions discover,request,read-own] [--expires-at <iso>] " : ""}[--dry-run] [--json]`);
      return;
    }
    const principalId = values.principal?.trim();
    if (!principalId) throw new ScoutCliError("--principal <id> is required.");
    const target = resolveWorkloadIdForTargetArg(positionals[0], deps.storeOptions);

    if (sub === "grant") {
      const payload: A2AAdminGrantUpsertRequest = {
        principalId,
        allowedActions: parseActionsCsv(values.actions),
        ...(values["expires-at"] ? { expiresAt: values["expires-at"].trim() } : {}),
      };
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, workloadId: target.workloadId, grant: payload }, () =>
          `[dry-run] Would grant ${payload.allowedActions.join(",")} on ${target.workloadId} to ${principalId}.`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(endpoint, "PUT", a2aAdminTargetGrantsPath(target.workloadId), payload, fetchImpl);
      ctx.output.writeValue(res, () => `Granted ${payload.allowedActions.join(",")} on ${target.workloadId} to ${principalId}.`);
      return;
    }

    if (values["dry-run"]) {
      ctx.output.writeValue({ dryRun: true, workloadId: target.workloadId, revokePrincipal: principalId }, () =>
        `[dry-run] Would revoke grant for ${principalId} on ${target.workloadId}.`,
      );
      return;
    }
    const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
    const res = await callControlApi(
      endpoint,
      "DELETE",
      a2aAdminTargetGrantPrincipalPath(target.workloadId, principalId),
      undefined,
      fetchImpl,
    );
    ctx.output.writeValue(res, () => `Revoked grant for ${principalId} on ${target.workloadId}.`);
    return;
  }

  if (sub === "team") {
    const teamSub = subArgs[0];
    const teamArgs = subArgs.slice(1);
    if (!teamSub || teamSub === "--help" || teamSub === "-h") {
      ctx.output.writeText(ADDRESS_USAGE);
      return;
    }
    const { values, positionals } = parseArgs({
      args: teamArgs,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        principal: { type: "string" },
        role: { type: "string" },
        actions: { type: "string" },
        "control-url": { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });
    if (teamSub === "list") {
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"]);
      const res = await callControlApi<{ teams: Array<Record<string, unknown>> }>(
        endpoint,
        "GET",
        A2A_ADMIN_TEAMS_PATH,
        undefined,
        fetchImpl,
      );
      ctx.output.writeValue(res, () => {
        if (!res.teams?.length) return "No A2A teams configured.";
        return res.teams.map((t) => `${String(t.teamId)}  (${String(t.displayName)})  members=${String(t.memberCount ?? 0)}`).join("\n");
      });
      return;
    }
    const teamId = positionals[0]?.trim();
    if (!teamId) throw new ScoutCliError(`Usage: scout address team ${teamSub} <team-slug> ...`);

    if (teamSub === "create") {
      const displayName = values.name?.trim() || teamId;
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, teamId, displayName }, () =>
          `[dry-run] Would create/update A2A team '${teamId}' (${displayName}).`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(endpoint, "PUT", a2aAdminTeamPath(teamId), { displayName }, fetchImpl);
      ctx.output.writeValue(res, () => `Saved A2A team '${teamId}' (${displayName}).`);
      return;
    }
    if (teamSub === "disable") {
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, teamId, action: "disable" }, () =>
          `[dry-run] Would disable A2A team '${teamId}'.`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(endpoint, "DELETE", a2aAdminTeamPath(teamId), undefined, fetchImpl);
      ctx.output.writeValue(res, () => `Disabled A2A team '${teamId}'.`);
      return;
    }
    if (teamSub === "add-member") {
      const principalId = values.principal?.trim();
      if (!principalId) throw new ScoutCliError("--principal <id> is required.");
      const role = (values.role?.trim() || "member") as "owner" | "admin" | "member";
      if (role !== "owner" && role !== "admin" && role !== "member") {
        throw new ScoutCliError("--role must be one of: owner, admin, member");
      }
      const body: A2AAdminTeamMemberUpsertRequest = {
        principalId,
        role,
        allowedActions: parseActionsCsv(values.actions),
      };
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, teamId, member: body }, () =>
          `[dry-run] Would add ${principalId} (${role}) to team '${teamId}'.`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(endpoint, "PUT", a2aAdminTeamMembersPath(teamId), body, fetchImpl);
      ctx.output.writeValue(res, () => `Added ${principalId} (${role}) to A2A team '${teamId}'.`);
      return;
    }
    if (teamSub === "remove-member") {
      const principalId = values.principal?.trim();
      if (!principalId) throw new ScoutCliError("--principal <id> is required.");
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, teamId, removePrincipal: principalId }, () =>
          `[dry-run] Would remove ${principalId} from A2A team '${teamId}'.`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(
        endpoint,
        "DELETE",
        a2aAdminTeamMemberPrincipalPath(teamId, principalId),
        undefined,
        fetchImpl,
      );
      ctx.output.writeValue(res, () => `Removed ${principalId} from A2A team '${teamId}'.`);
      return;
    }
    throw new ScoutCliError(`Unknown team subcommand '${teamSub}'.`);
  }

  if (sub === "invite") {
    const inviteSub = subArgs[0];
    const inviteArgs = subArgs.slice(1);
    if (!inviteSub || subArgs.includes("--help") || subArgs.includes("-h")) {
      ctx.output.writeText(ADDRESS_USAGE);
      return;
    }
    const { values, positionals } = parseArgs({
      args: inviteArgs,
      allowPositionals: true,
      options: {
        actions: { type: "string" },
        "max-uses": { type: "string" },
        "expires-at": { type: "string" },
        "grant-expires-at": { type: "string" },
        note: { type: "string" },
        workload: { type: "string" },
        "token-file": { type: "string" },
        principal: { type: "string" },
        issuer: { type: "string" },
        subject: { type: "string" },
        "control-url": { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });

    if (inviteSub === "list") {
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"]);
      const workloadRef = values.workload?.trim();
      const workloadId = workloadRef ? resolveWorkloadIdForTargetArg(workloadRef, deps.storeOptions).workloadId : undefined;
      const query = workloadId ? `?workloadId=${encodeURIComponent(workloadId)}` : "";
      const res = await callControlApi<{ invites: A2APeerInviteRecord[] }>(
        endpoint,
        "GET",
        `${A2A_ADMIN_INVITES_PATH}${query}`,
        undefined,
        fetchImpl,
      );
      ctx.output.writeValue(res, () => {
        if (!res.invites?.length) return "No A2A peer invites found.";
        return res.invites
          .map((inv) =>
            `${inv.inviteId}  ${inv.agentId} (${inv.workloadId})  uses=${inv.useCount}/${inv.maxUses}  actions=${inv.allowedActions.join(",")}${inv.revokedAt ? "  [revoked]" : ""}`,
          )
          .join("\n");
      });
      return;
    }

    if (inviteSub === "create") {
      const targetArg = positionals[0]?.trim();
      if (!targetArg) throw new ScoutCliError("Usage: scout address invite create <agent|wl_...> [options]");
      const { workloadId, agentId } = resolveWorkloadIdForTargetArg(targetArg, deps.storeOptions);
      const maxUses = values["max-uses"] !== undefined ? Number(values["max-uses"]) : 1;
      if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
        throw new ScoutCliError("--max-uses must be an integer between 1 and 100.");
      }
      const body: A2APeerInviteCreateRequest = {
        workloadId,
        allowedActions: parseActionsCsv(values.actions),
        maxUses,
        ...(values["expires-at"]?.trim() ? { expiresAt: values["expires-at"].trim() } : {}),
        ...(values["grant-expires-at"]?.trim() ? { grantExpiresAt: values["grant-expires-at"].trim() } : {}),
        ...(values.note?.trim() ? { note: values.note.trim() } : {}),
      };
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, agentId, invite: body }, () =>
          `[dry-run] Would create peer invite for ${agentId ?? workloadId} (maxUses=${maxUses}, actions=${body.allowedActions.join(",")}).`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi<A2APeerInviteCreateResponse>(
        endpoint,
        "POST",
        A2A_ADMIN_INVITES_PATH,
        body,
        fetchImpl,
      );
      ctx.output.writeValue(res, () => [
        `Created A2A peer invite ${res.invite.inviteId} for ${res.invite.agentId} (${res.invite.canonicalUrl}).`,
        `Token (shown once — share out-of-band): ${res.token}`,
        `Redeem with: scout address invite redeem --token-file <file> (or OPENSCOUT_A2A_INVITE_TOKEN)`,
      ].join("\n"));
      return;
    }

    if (inviteSub === "revoke") {
      const inviteId = positionals[0]?.trim();
      if (!inviteId) throw new ScoutCliError("Usage: scout address invite revoke <invite-id>");
      if (values["dry-run"]) {
        ctx.output.writeValue({ dryRun: true, inviteId, action: "revoke" }, () =>
          `[dry-run] Would revoke A2A peer invite '${inviteId}'.`,
        );
        return;
      }
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi(endpoint, "DELETE", a2aAdminInvitePath(inviteId), undefined, fetchImpl);
      ctx.output.writeValue(res, () => `Revoked A2A peer invite '${inviteId}'.`);
      return;
    }

    if (inviteSub === "redeem") {
      let token = positionals[0]?.trim() || ctx.env.OPENSCOUT_A2A_INVITE_TOKEN?.trim() || "";
      if (values["token-file"]?.trim()) {
        try {
          token = readFileSync(values["token-file"].trim(), "utf8").trim();
        } catch (error) {
          throw new ScoutCliError(`Could not read --token-file: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!isValidA2APeerInviteToken(token)) {
        throw new ScoutCliError("A valid ai_... peer invite token is required (use --token-file or OPENSCOUT_A2A_INVITE_TOKEN).");
      }
      if (values["dry-run"]) {
        ctx.output.writeValue(
          {
            dryRun: true,
            action: "redeem",
            tokenValid: true,
            ...(values.principal?.trim() ? { principalId: values.principal.trim() } : {}),
            ...(values.issuer?.trim() ? { issuer: values.issuer.trim() } : {}),
            ...(values.subject?.trim() ? { subject: values.subject.trim() } : {}),
          },
          () => "[dry-run] Invite token format is valid; would redeem peer invite against the A2A control plane.",
        );
        return;
      }
      const body: A2APeerInviteRedeemRequest = {
        token,
        ...(values.principal?.trim() ? { principalId: values.principal.trim() } : {}),
        ...(values.issuer?.trim() ? { issuer: values.issuer.trim() } : {}),
        ...(values.subject?.trim() ? { subject: values.subject.trim() } : {}),
      };
      const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
      const res = await callControlApi<A2APeerInviteRedeemResponse>(
        endpoint,
        "POST",
        A2A_INVITE_REDEEM_PATH,
        body,
        fetchImpl,
      );
      ctx.output.writeValue(res, () =>
        `Redeemed peer invite for ${res.agentId} (${res.canonicalUrl}) as ${res.principalId} [${res.allowedActions.join(", ")}].`,
      );
      return;
    }

    throw new ScoutCliError(`Unknown invite subcommand '${inviteSub}'.`);
  }

  if (sub === "revoke-subject") {
    const { values } = parseArgs({
      args: subArgs,
      options: {
        issuer: { type: "string" },
        subject: { type: "string" },
        reason: { type: "string" },
        "control-url": { type: "string" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout address revoke-subject --issuer <url> --subject <sub> [--reason <text>] [--dry-run] [--json]");
      return;
    }
    const issuer = values.issuer?.trim();
    const subject = values.subject?.trim();
    if (!issuer || !subject) {
      throw new ScoutCliError("--issuer <url> and --subject <sub> are required.");
    }
    const body: A2AAdminRevocationRequest = {
      issuer,
      subject,
      ...(values.reason?.trim() ? { reason: values.reason.trim() } : {}),
    };
    if (values["dry-run"]) {
      ctx.output.writeValue({ dryRun: true, revocation: body }, () =>
        `[dry-run] Would revoke subject '${subject}' from issuer '${issuer}'.`,
      );
      return;
    }
    const endpoint = await resolveControlPlane(ctx, deps, values["control-url"], { dryRun: true });
    const res = await callControlApi(endpoint, "POST", A2A_ADMIN_REVOCATIONS_PATH, body, fetchImpl);
    ctx.output.writeValue(res, () => `Revoked subject '${subject}' from issuer '${issuer}'.`);
    return;
  }

  throw new ScoutCliError(`Unknown address subcommand '${sub}'. Run 'scout address --help' for usage.`);
}
