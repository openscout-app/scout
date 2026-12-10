import {
  inspectLocalTlsStatus,
  provisionLocalTlsCertificate,
  readLocalTlsState,
  resolveLocalTlsPaths,
  resolveLocalTlsRendezvousAuth,
  revokeLocalTlsHost,
  type LocalTlsFrontDoorClient,
} from "@openscout/runtime";
import { loadOrCreateNodeIdentity, resolveWebPort } from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export function renderServerTlsHelp(): string {
  return [
    "scout server tls — Zero-CA-trust local & tailnet HTTPS via <slug>.local.oscout.net (per-node Let's Encrypt DNS-01)",
    "",
    "Usage:",
    "  scout server tls status [--check-dns] [--json]",
    "  scout server tls provision [--ip <127.0.0.1|lan|tailscale-ip>] [--staging] [--dry-run] [--force] [--json]",
    "  scout server tls renew [--ip <addr>] [--staging] [--dry-run] [--force] [--json]",
    "  scout server tls revoke [--json]",
    "",
    "Options:",
    "  --ip <ipv4>              Loopback (127.0.0.1), RFC1918 LAN, or Tailscale 100.64.0.0/10 IPv4 (default 127.0.0.1)",
    "  --staging                Use Let's Encrypt staging ACME directory (for testing without rate limits)",
    "  --dry-run                Preview planned hostname and paths without requesting DNS or ACME issuance",
    "  --force                  Re-issue even if an existing certificate has >30 days remaining",
    "  --check-dns              Resolve the claimed hostname to verify router DNS rebinding protection does not block it",
    "  --rendezvous-url <url>   Override front-door URL (default https://mesh.oscout.net)",
    "  --token <token>          Override bearer credential (default: mesh-bridge.json osbr_ or OPENSCOUT_MESH_RENDEZVOUS_SESSION)",
    "  --node-id <id>           Override local node id",
    "  --json                   Machine-readable JSON output",
    "",
    "Private keys are generated locally (0600) and never leave this host. The front door",
    "only manages scoped A and _acme-challenge TXT records under <opaque-slug>.local.oscout.net.",
  ].join("\n");
}

export type ServerTlsParsedArgs = {
  action: "status" | "provision" | "renew" | "revoke";
  ipv4?: string;
  staging: boolean;
  dryRun: boolean;
  force: boolean;
  checkDns: boolean;
  rendezvousUrl?: string;
  token?: string;
  nodeId?: string;
  help: boolean;
};

export function parseServerTlsArgs(args: string[]): ServerTlsParsedArgs {
  let action: ServerTlsParsedArgs["action"] = "status";
  let ipv4: string | undefined;
  let staging = false;
  let dryRun = false;
  let force = false;
  let checkDns = false;
  let rendezvousUrl: string | undefined;
  let token: string | undefined;
  let nodeId: string | undefined;
  let help = false;

  const rest = [...args];
  if (rest[0] && !rest[0].startsWith("-")) {
    const sub = rest.shift()!;
    if (sub === "help") {
      help = true;
    } else if (sub === "status" || sub === "provision" || sub === "renew" || sub === "revoke") {
      action = sub;
    } else {
      throw new ScoutCliError(`Unknown \`scout server tls\` subcommand: ${sub}. Expected status, provision, renew, or revoke.`);
    }
  }

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      // Handled globally by command context.
    } else if (arg === "--staging") {
      staging = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--check-dns") {
      checkDns = true;
    } else if (arg === "--ip") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw new ScoutCliError("--ip requires an IPv4 address.");
      ipv4 = value.trim();
    } else if (arg.startsWith("--ip=")) {
      ipv4 = arg.slice("--ip=".length).trim();
    } else if (arg === "--rendezvous-url") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw new ScoutCliError("--rendezvous-url requires a URL.");
      rendezvousUrl = value.trim();
    } else if (arg.startsWith("--rendezvous-url=")) {
      rendezvousUrl = arg.slice("--rendezvous-url=".length).trim();
    } else if (arg === "--token") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw new ScoutCliError("--token requires a value.");
      token = value.trim();
    } else if (arg.startsWith("--token=")) {
      token = arg.slice("--token=".length).trim();
    } else if (arg === "--node-id") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw new ScoutCliError("--node-id requires a value.");
      nodeId = value.trim();
    } else if (arg.startsWith("--node-id=")) {
      nodeId = arg.slice("--node-id=".length).trim();
    } else {
      throw new ScoutCliError(`Unknown flag for \`scout server tls\`: ${arg}`);
    }
  }

  return { action, ipv4, staging, dryRun, force, checkDns, rendezvousUrl, token, nodeId, help };
}

export async function runServerTlsCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: {
    supportDirectory?: string;
    client?: LocalTlsFrontDoorClient;
    fetchImpl?: typeof fetch;
    acmeDirectoryUrl?: string;
    waitForPropagation?: () => Promise<void>;
  } = {},
): Promise<void> {
  const parsed = parseServerTlsArgs(args);
  if (parsed.help) {
    context.output.writeText(renderServerTlsHelp());
    return;
  }

  const webPort = resolveWebPort(context.env);
  const supportDirectory = deps.supportDirectory;

  if (parsed.action === "status") {
    const report = await inspectLocalTlsStatus({
      supportDirectory,
      webPort,
      checkDns: parsed.checkDns,
    });
    context.output.writeValue(report, () => {
      if (!report.configured) {
        return [
          "Local HTTPS: not configured",
          `  Fallback: http://127.0.0.1:${webPort}`,
          "  Setup:    scout server tls provision [--ip 127.0.0.1|<tailscale-ip>]",
        ].join("\n");
      }
      return [
        `Local HTTPS: ${report.valid ? "active" : "expired/invalid"}${report.staging ? " (staging)" : ""}`,
        `  URL:        ${report.url}`,
        `  Hostname:   ${report.hostname} -> ${report.ipv4}`,
        `  Expires:    ${report.notAfter} (${report.daysRemaining ?? 0}d remaining${report.needsRenewal ? ", renewal due" : ""})`,
        `  Cert:       ${report.certPath}`,
        `  Key:        ${report.keyPath}`,
        ...(report.dnsCheck ? [`  DNS check:  ${report.dnsCheck.ok ? "ok" : "failed"} — ${report.dnsCheck.detail}`] : []),
      ].join("\n");
    });
    return;
  }

  if (parsed.action === "revoke") {
    const auth = resolveLocalTlsRendezvousAuth(context.env, supportDirectory);
    const result = await revokeLocalTlsHost({
      supportDirectory,
      rendezvousUrl: parsed.rendezvousUrl ?? auth.rendezvousUrl,
      bearerToken: parsed.token ?? auth.bearerToken ?? undefined,
      client: deps.client,
      fetchImpl: deps.fetchImpl,
    });
    context.output.writeValue(result, () =>
      result.released
        ? `Released local HTTPS hostname ${result.hostname} (${result.slug}) and removed local certificate files.`
        : "No local HTTPS certificate is configured on this host.",
    );
    return;
  }

  // provision | renew
  const existingState = readLocalTlsState(resolveLocalTlsPaths(supportDirectory));
  const auth = resolveLocalTlsRendezvousAuth(context.env, supportDirectory);
  const nodeId = parsed.nodeId ?? loadOrCreateNodeIdentity().keyId;
  const ipv4 = parsed.ipv4 ?? existingState?.ipv4 ?? "127.0.0.1";

  const result = await provisionLocalTlsCertificate({
    nodeId,
    ipv4,
    supportDirectory,
    rendezvousUrl: parsed.rendezvousUrl ?? auth.rendezvousUrl,
    bearerToken: parsed.token ?? auth.bearerToken ?? undefined,
    staging: parsed.staging,
    acmeDirectoryUrl: deps.acmeDirectoryUrl,
    force: parsed.force,
    dryRun: parsed.dryRun,
    webPort,
    client: deps.client,
    fetchImpl: deps.fetchImpl,
    ...(deps.waitForPropagation ? { waitForPropagation: deps.waitForPropagation } : {}),
  });

  context.output.writeValue(result, () => {
    if (result.action === "dry_run") {
      return [
        "Dry run — would provision local HTTPS certificate:",
        `  Hostname: ${result.hostname} -> ${result.ipv4}`,
        `  URL:      ${result.url}`,
        `  Cert:     ${result.certPath}`,
        `  Key:      ${result.keyPath}`,
        `  Mode:     ${result.staging ? "Let's Encrypt staging" : "Let's Encrypt production"}`,
      ].join("\n");
    }
    const label = result.action === "unchanged"
      ? "Local HTTPS certificate is already up to date"
      : result.action === "renewed"
        ? "Renewed local HTTPS certificate"
        : "Provisioned local HTTPS certificate";
    return [
      `${label}${result.staging ? " (staging)" : ""}:`,
      `  URL:      ${result.url}`,
      `  Hostname: ${result.hostname} -> ${result.ipv4}`,
      `  Expires:  ${result.notAfter} (${result.daysRemaining ?? 0}d remaining)`,
      `  Cert:     ${result.certPath}`,
      `  Key:      ${result.keyPath}`,
      "",
      "Enable native HTTPS on the local web server with:",
      `  OPENSCOUT_WEB_TLS_CERT=${result.certPath} OPENSCOUT_WEB_TLS_KEY=${result.keyPath} OPENSCOUT_WEB_PUBLIC_ORIGIN=${result.url}`,
    ].join("\n");
  });
}
