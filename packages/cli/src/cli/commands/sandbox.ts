import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  AppleContainerSandboxProvider,
  createDaemonOciEgressSidecar,
  defaultSandboxLeaseDbPath,
  HostSandboxProvider,
  loadDaemonSandboxSidecarSettings,
  loadSandboxProfiles,
  OciSandboxProvider,
  resolveOpenScoutStateDirectory,
  resolveStableLocalNodeId,
  SandboxLeaseStore,
  SandboxManager,
  type SandboxReclaimReport,
} from "@openscout/runtime";
import type { SandboxLease, SandboxProviderHealth } from "@openscout/protocol";
import type { ScoutCommandContext } from "../context.ts";

const SANDBOX_USAGE = [
  "Usage: scout sandbox <subcommand> [options]",
  "",
  "Subcommands:",
  "  doctor [--json]                      Check available local sandbox providers",
  "  ls [--all] [--json]                  List sandbox leases recorded on this host",
  "  describe <profile> [--json]          Show effective capability & enforcement claims for a profile",
  "  reclaim [--dry-run] [--json]         Reconcile orphaned sandbox resources without deleting dirty work",
  "",
  "Configure profiles in ~/.openscout/config.json (under sandbox.profiles).",
].join("\n");

function resolveSupportDir(ctx: ScoutCommandContext): string {
  return resolveOpenScoutStateDirectory(ctx.env);
}

function resolveOwnerNodeId(ctx: ScoutCommandContext): string {
  return resolveStableLocalNodeId({
    configuredNodeId: ctx.env.OPENSCOUT_NODE_ID?.trim() || undefined,
    nodeName: ctx.env.OPENSCOUT_NODE_NAME?.trim() || hostname(),
    meshId: ctx.env.OPENSCOUT_MESH_ID?.trim() || "openscout",
    supportDirectory: resolveSupportDir(ctx),
  });
}

function buildManager(
  ctx: ScoutCommandContext,
  options: { openStore?: boolean } = {},
): { manager: SandboxManager; store?: SandboxLeaseStore } {
  // Match broker-daemon: load profiles only from trusted host config (~/.openscout/config.json),
  // never from an untrusted caller-selected repository directory.
  const supportDir = resolveSupportDir(ctx);
  const profiles = loadSandboxProfiles();
  const dbPath = defaultSandboxLeaseDbPath(supportDir);
  // Never auto-create an empty lease DB on reclaim; missing DB must refuse destructive reclamation.
  const store = options.openStore && existsSync(dbPath) ? new SandboxLeaseStore(dbPath) : undefined;
  const sidecarSettings = loadDaemonSandboxSidecarSettings({ env: ctx.env });
  const egressSidecar = sidecarSettings
    ? createDaemonOciEgressSidecar({
        image: sidecarSettings.image,
        listenPort: sidecarSettings.listenPort,
        bridgeRootDir: join(supportDir, "sandbox-bridges"),
        env: ctx.env,
      })
    : undefined;
  const manager = new SandboxManager({
    ownerNodeId: resolveOwnerNodeId(ctx),
    store,
    profiles,
    providers: [
      new HostSandboxProvider(),
      new OciSandboxProvider({
        allowedHarnessHomeRoot: join(supportDir, "sandboxes"),
        ...(egressSidecar ? { egressSidecar } : {}),
      }),
      new AppleContainerSandboxProvider({
        allowedHarnessHomeRoot: join(supportDir, "sandboxes"),
      }),
    ],
  });
  return { manager, store };
}

function renderDoctor(entries: readonly SandboxProviderHealth[]): string {
  return entries
    .map((entry) => {
      const state = entry.available ? "ready" : "unavailable";
      const engine = entry.engine
        ? ` (${entry.engine.name} ${entry.engine.version}${entry.engine.context ? `, context=${entry.engine.context}` : ""})`
        : "";
      const reason = !entry.available && entry.reason ? ` - ${entry.reason}` : "";
      return `${entry.id.padEnd(16)} ${state}${engine}${reason}`;
    })
    .join("\n");
}

function renderLeases(leases: readonly SandboxLease[]): string {
  if (leases.length === 0) {
    return "No sandbox leases recorded on this host.";
  }
  return leases
    .map((lease) => {
      const resource = lease.resourceId ? ` resource=${lease.resourceId}` : "";
      return `${lease.leaseId}  ${lease.provider}/${lease.profile}  state=${lease.state}  gen=${lease.generation}${resource}`;
    })
    .join("\n");
}

function renderReclaim(report: SandboxReclaimReport): string {
  if (report.candidates.length === 0) {
    return report.dryRun
      ? "Dry run: no orphaned or expired sandbox resources found."
      : "No orphaned or expired sandbox resources found.";
  }
  const header = report.dryRun
    ? `Dry run (${report.candidates.length} candidate${report.candidates.length === 1 ? "" : "s"}, 0 applied):`
    : `Reclaimed ${report.applied} of ${report.candidates.length} candidate${report.candidates.length === 1 ? "" : "s"}:`;
  const lines = report.candidates.map(
    (c) => `  ${c.action.padEnd(15)} ${c.provider}  lease=${c.leaseId ?? "-"}  resource=${c.resourceId ?? "-"}  (${c.reason})`,
  );
  return [header, ...lines].join("\n");
}

export async function runSandboxCommand(
  ctx: ScoutCommandContext,
  args: string[],
  injectedManager?: SandboxManager,
): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.output.writeText(SANDBOX_USAGE);
    return;
  }

  if (sub === "doctor") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: { help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout sandbox doctor [--json]");
      return;
    }
    const { manager } = injectedManager ? { manager: injectedManager } : buildManager(ctx);
    const report = await manager.doctor();
    ctx.output.writeValue(report, renderDoctor);
    return;
  }

  if (sub === "ls" || sub === "list") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        all: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout sandbox ls [--all] [--json]");
      return;
    }
    const dbPath = defaultSandboxLeaseDbPath(resolveSupportDir(ctx));
    if (!existsSync(dbPath)) {
      ctx.output.writeValue([] as SandboxLease[], renderLeases);
      return;
    }
    const store = new SandboxLeaseStore(dbPath);
    try {
      const ownerNodeId = resolveOwnerNodeId(ctx);
      const leases = values.all ? store.list({ ownerNodeId }) : store.listActive(ownerNodeId);
      ctx.output.writeValue(leases, renderLeases);
    } finally {
      store.close();
    }
    return;
  }

  if (sub === "describe") {
    const { positionals, values } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout sandbox describe <profile> [--json]");
      return;
    }
    const [profileName] = positionals;
    if (!profileName?.trim()) {
      throw new Error("Usage: scout sandbox describe <profile> [--json]");
    }
    const { manager } = injectedManager ? { manager: injectedManager } : buildManager(ctx);
    const result = await manager.describeProfile(profileName.trim());
    ctx.output.writeValue(result, ({ profile, config, capabilities }) => {
      const hasWag = (config.proxiedRoutes ?? []).some((route) => route.auth.mode === "wag");
      const modeLabel = config.executionMode
        ?? (hasWag || config.workload ? "workload (implicit)" : "any (work or workload)");
      return [
        `Profile: ${profile} (provider=${config.provider})`,
        `Execution mode: ${modeLabel}${config.workload ? ` (workload=${config.workload})` : ""}`,
        `Boundary: ${capabilities.boundary.value} [${capabilities.boundary.enforcement.level}/${capabilities.boundary.enforcement.trust}]`,
        `Shared kernel: ${capabilities.sharedKernelWithHost ? "yes" : "no"}`,
        `Filesystem: ${capabilities.filesystem.value} [${capabilities.filesystem.enforcement.trust}]`,
        `Network: ${capabilities.network.value} [${capabilities.network.enforcement.trust}] (hostLoopback=${capabilities.network.hostLoopbackReachable}, lan=${capabilities.network.lanReachable}, tailnet=${capabilities.network.tailnetReachable})`,
        `Credentials: ${capabilities.credentials.value.join(", ")} [${capabilities.credentials.enforcement.trust}]`,
        `Exposures: ${capabilities.credentials.exposures.length > 0 ? capabilities.credentials.exposures.join(", ") : "none"}`,
        `Persistence: ${capabilities.persistence}`,
      ].join("\n");
    });
    return;
  }

  if (sub === "reclaim") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout sandbox reclaim [--dry-run] [--json]");
      return;
    }
    const built = injectedManager
      ? { manager: injectedManager, store: undefined }
      : buildManager(ctx, { openStore: true });
    try {
      const report = await built.manager.reclaim({ dryRun: values["dry-run"] === true });
      ctx.output.writeValue(report, renderReclaim);
    } finally {
      built.store?.close();
    }
    return;
  }

  throw new Error(`Unknown sandbox subcommand '${sub}'.\n\n${SANDBOX_USAGE}`);
}
