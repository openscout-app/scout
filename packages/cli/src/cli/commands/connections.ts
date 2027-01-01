import type { ConnectionsSnapshot } from "@openscout/protocol";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const CONNECTIONS_HELP = `scout connections — unified view of this machine, your machines, connected assistants, and access

  scout connections [status] [--json]
  scout connections revoke <grant-id> [--dry-run] [--propose] [--rationale <text>] [--json]
  scout connections revoke --request-id <id> [--dry-run] [--propose] [--rationale <text>] [--json]

Projected directly from this host's authoritative runtime state (no separate store).
Use --dry-run to preview revoking an assistant grant without mutating state.
Use --propose to queue an operator decision on the local hub instead of revoking directly.
`;

export type ConnectionsCommand =
  | { kind: "status" }
  | {
    kind: "revoke";
    grantId?: string;
    requestId?: string;
    dryRun: boolean;
    propose: boolean;
    rationale?: string;
  };

export function parseConnectionsArgs(args: string[]): ConnectionsCommand {
  const filtered = args.filter((arg) => arg !== "--json");
  const [first = "status", ...rest] = filtered;
  if (first === "status") {
    if (rest.length > 0) {
      throw new ScoutCliError(`unexpected arguments for connections status: ${rest.join(" ")}`);
    }
    return { kind: "status" };
  }
  if (first !== "revoke") {
    throw new ScoutCliError(`unknown connections subcommand: ${first} (expected status or revoke)`);
  }

  let grantId: string | undefined;
  let requestId: string | undefined;
  let rationale: string | undefined;
  let dryRun = false;
  let propose = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token === "--propose") { propose = true; continue; }
    if (token === "--request-id" || token.startsWith("--request-id=")) {
      const value = token === "--request-id" ? rest[++i] : token.slice("--request-id=".length);
      if (!value?.trim() || value.startsWith("--")) throw new ScoutCliError("missing value for --request-id");
      if (requestId) throw new ScoutCliError("duplicate flag: --request-id");
      requestId = value.trim();
      continue;
    }
    if (token === "--rationale" || token.startsWith("--rationale=")) {
      const value = token === "--rationale" ? rest[++i] : token.slice("--rationale=".length);
      if (!value?.trim() || value.startsWith("--")) throw new ScoutCliError("missing value for --rationale");
      if (rationale) throw new ScoutCliError("duplicate flag: --rationale");
      rationale = value.trim();
      continue;
    }
    if (token.startsWith("-")) {
      throw new ScoutCliError(`unknown flag for connections revoke: ${token}`);
    }
    if (grantId) throw new ScoutCliError("provide only one grant ID");
    grantId = token.trim();
  }

  if ((grantId && requestId) || (!grantId && !requestId)) {
    throw new ScoutCliError("connections revoke requires one grant ID or --request-id <id>, not both");
  }
  return { kind: "revoke", grantId, requestId, dryRun, propose, rationale };
}

function formatReadiness(readiness: string): string {
  switch (readiness) {
    case "requires_reapproval": return "needs re-approval (classical key)";
    case "waiting_for_transport": return "approved · waiting for Tailscale";
    case "ready": return "ready to connect";
    case "connected": return "connected";
    case "expired": return "expired";
    case "revoked": return "revoked";
    default: return readiness;
  }
}

export function renderConnectionsSnapshot(snapshot: ConnectionsSnapshot): string {
  const lines: string[] = [];
  const host = snapshot.thisMachine;
  lines.push(`This machine: ${host.label} (${host.nodeId})`);
  const transportLabel = host.transportMode === "mesh"
    ? "mesh"
    : host.transportMode === "guest"
      ? (host.transportReady ? "guest Tailscale TLS ready" : "guest TLS waiting for Tailscale")
      : "local only";
  lines.push(`  Transport: ${transportLabel} (operator scope: ${host.operatorScope})`);
  if (host.fingerprint) lines.push(`  Identity: ${host.fingerprint}`);

  lines.push("");
  lines.push(`My machines (${snapshot.machines.length}):`);
  for (const machine of snapshot.machines) {
    const badge = machine.local ? "this machine" : machine.tier ? `${machine.status} · ${machine.tier}` : machine.status;
    lines.push(`  - ${machine.label} (${machine.id}) · ${badge}`);
  }

  lines.push("");
  lines.push(`Connected assistants & access (${snapshot.access.activeAssistantCount} active):`);
  if (snapshot.assistants.length === 0) {
    lines.push("  None on this machine.");
  } else {
    for (const assistant of snapshot.assistants) {
      const targets = assistant.allowedTargets.length ? assistant.allowedTargets.join(", ") : "(none)";
      const contact = assistant.lastUsedAt ? new Date(assistant.lastUsedAt).toISOString() : "no contact yet";
      lines.push(`  - ${assistant.label} [${assistant.id}] · ${formatReadiness(assistant.readiness)}`);
      lines.push(`    May ask: ${targets} · Expires: ${new Date(assistant.expiresAt).toISOString()} · Last contact: ${contact}`);
    }
  }

  if (snapshot.access.pendingProposalCount > 0) {
    lines.push("");
    lines.push(`Pending proposals (${snapshot.access.pendingProposalCount}):`);
    for (const proposal of snapshot.access.pendingProposals) {
      lines.push(`  - ${proposal.id} (${proposal.kind}): ${proposal.rationale}`);
    }
  }

  lines.push("");
  const adv = snapshot.advancedNetworking;
  lines.push(
    `Advanced networking (optional): ${adv.directNetworkingOptedIn ? "mesh enabled" : "hosted-first"}`
    + ` · ${adv.trustedPeerCount} trusted peer${adv.trustedPeerCount === 1 ? "" : "s"}`
    + (adv.pendingEnrollmentCount > 0 ? ` · ${adv.pendingEnrollmentCount} pending enrollment${adv.pendingEnrollmentCount === 1 ? "" : "s"}` : ""),
  );

  return lines.join("\n");
}

export async function runConnectionsCommand(
  context: Pick<ScoutCommandContext, "output">,
  args: string[],
  options: { brokerUrl?: string; fetchImpl?: (url: URL, init: RequestInit) => Promise<Response> } = {},
): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(CONNECTIONS_HELP);
    return;
  }
  const command = parseConnectionsArgs(args);
  const json = args.includes("--json") || context.output.mode === "json";
  const brokerUrl = options.brokerUrl ?? resolveBrokerControlUrl();
  const fetchImpl = options.fetchImpl ?? fetch;
  const write = <T>(value: T, render: (value: T) => string) => {
    if (json) context.output.writeText(JSON.stringify(value, null, 2));
    else context.output.writeValue(value, render);
  };

  if (command.kind === "status") {
    let response: Response;
    try {
      response = await fetchImpl(new URL("/v1/connections", brokerUrl), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new ScoutCliError(`connections status could not reach the runtime: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new ScoutCliError(`connections status failed (HTTP ${response.status}): ${await response.text().catch(() => response.statusText)}`);
    }
    const snapshot = await response.json() as ConnectionsSnapshot;
    write(snapshot, renderConnectionsSnapshot);
    return;
  }

  // Revoke flow: --dry-run or --propose goes through /v1/hub/proposals; direct local revoke calls /v1/guest-grants/revoke.
  const targetBody = command.grantId ? { grantId: command.grantId } : { requestId: command.requestId };
  if (command.dryRun || command.propose) {
    const body = {
      change: { kind: "guest-revoke", ...targetBody },
      rationale: command.rationale ?? (command.dryRun ? "Preview guest grant revocation" : "Revoke guest grant"),
      ...(command.dryRun ? { dryRun: true } : {}),
    };
    const response = await fetchImpl(new URL("/v1/hub/proposals", brokerUrl), {
      method: "POST",
      redirect: "error",
      headers: { accept: "application/json", "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let detail = response.statusText;
      try {
        const parsed = await response.json() as { error?: string; detail?: string };
        detail = parsed.detail || parsed.error || detail;
      } catch { /* preserve status text */ }
      throw new ScoutCliError(`connections revoke failed (HTTP ${response.status}): ${detail}`);
    }
    const result = await response.json() as { id: string; state: string; preview?: { before?: { label?: string; id?: string } } };
    write(result, (value) => command.dryRun
      ? `Dry-run preview: would revoke ${value.preview?.before?.label ?? targetBody.grantId ?? targetBody.requestId} (${value.preview?.before?.id ?? ""}).`
      : `Queued operator proposal ${value.id} (${value.state}) to revoke ${value.preview?.before?.label ?? targetBody.grantId ?? targetBody.requestId}.`);
    return;
  }

  const response = await fetchImpl(new URL("/v1/guest-grants/revoke", brokerUrl), {
    method: "POST",
    redirect: "error",
    headers: { accept: "application/json", "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(targetBody),
  });
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const parsed = await response.json() as { error?: string; detail?: string };
      detail = parsed.detail || parsed.error || detail;
    } catch { /* preserve status text */ }
    throw new ScoutCliError(`connections revoke failed (HTTP ${response.status}): ${detail}`);
  }
  const result = await response.json() as { ok: boolean; grant?: { id: string; label: string } };
  write(result, (value) => value.grant ? `Revoked ${value.grant.label} (${value.grant.id}).` : "Revoked.");
}
