import { required } from "./errors.ts";
import { ALL_AUTO_MCP_HOSTS } from "./commands/host-setup.ts";
import { resolveHostPath, type ScoutMcpInstallHost } from "./commands/mcp-install.ts";
import { directScoutServers, inspectScoutPlugins } from "./mcp-install-wiring.ts";
import { inspectMeshBridgeCredentialConfig, inspectNodeIdentity, type NodeIdentityInspection } from "@openscout/runtime/mesh";
import { resolveMeshRendezvousPublishConfig } from "@openscout/runtime";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import {
  probeSharedMcpServer,
  readSharedMcpOptIn,
  resolveSharedMcpSupportDirectories,
  sharedMcpOptInPath,
  type SharedMcpListenerProbe,
  type SharedMcpSupportResolution,
} from "@openscout/runtime/extensions";
import { MINIMUM_BUN_VERSION, supportedBunVersion } from "../../bin/bun-preflight.mjs";
import { loadScoutCoreReport } from "../lib/core/setup/readiness.ts";
import { assessCoreSetupCompletion, loadSystemProbeDoctorReport } from "@openscout/runtime/setup";
import type { ScoutCommandContext } from "./context.ts";
import type { getRuntimeBrokerServiceStatus } from "../lib/app/host/runtime-service-client.ts";
import { loadHarnessCatalogSnapshot } from "@openscout/runtime/harnesses";
import { loadNativeScoutdDoctorReport, type NativeScoutdDoctorReport } from "./scoutd.ts";
import { spawn } from "node:child_process";
import { readMeshTrustedPeers, type MeshTrustedPeerListing } from "../lib/core/mesh/trust-service.ts";
import { postQuantumWarnings } from "../lib/core/mesh/service.ts";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import type { HostInventory } from "../lib/host/inventory.ts";
import { loadHostManifest } from "../lib/host/host-manifest.ts";
import { formatScoutNodeBuild, isScoutBuildMismatch } from "@openscout/protocol";
import type { ScoutMeshOverview } from "../lib/core/mesh/overview.ts";
import {
  resolveMeshBridgeDesiredState,
  resolveMeshBridgeExtension,
  type MeshBridgeExtension,
} from "@openscout/runtime/mesh";

/** The executing Bun, not a different executable found later on PATH. */
export function doctorBunReport(version = process.versions.bun) {
  return { version: version ?? null, minimum: MINIMUM_BUN_VERSION,
    supported: supportedBunVersion(version), upgrade: "bun upgrade" };
}

export const DOCTOR_CHECK_NAMES = ["broker", "store", "native", "runtimes", "mesh-bridge", "mesh-identity", "mesh-versions", "shared-mcp", "probes", "post-quantum", "host", "wired"] as const;
export type DoctorCheckName = typeof DOCTOR_CHECK_NAMES[number];
export type DoctorCheck = {
  name: DoctorCheckName;
  harnesses?: HarnessWiring[];
  state: "working" | "impaired" | "inconclusive";
  detail: string;
  next?: string;
};
export type DoctorAssessmentState = "ready" | "impaired" | "inconclusive";

export function coreServiceStateToDoctorState(state: "working" | "starting" | "impaired" | "inconclusive"): DoctorCheck["state"] {
  if (state === "working") return "working";
  if (state === "impaired") return "impaired";
  return "inconclusive";
}

export function assessDoctorChecks(
  checks: readonly Pick<DoctorCheck, "state">[],
  bunSupported = true,
): DoctorAssessmentState {
  if (!bunSupported || checks.some(check => check.state === "impaired")) return "impaired";
  if (checks.some(check => check.state === "inconclusive")) return "inconclusive";
  return "ready";
}

export function doctorExitCode(assessment: DoctorAssessmentState): 0 | 1 | 2 {
  return assessment === "ready" ? 0 : assessment === "impaired" ? 1 : 2;
}
export const DOCTOR_CHECK_TIMEOUT_MS = 6_000;
const NEXT_DETAIL = "scout doctor --detail";
const brief = (text: string): string => text.replace(/\s+/g, " ").slice(0, 360);

export function doctorBrokerCheck(broker: Awaited<ReturnType<typeof getRuntimeBrokerServiceStatus>>): DoctorCheck {
  // A transport failure cannot prove that the broker is unhealthy. A received
  // health response can; preserve the service's health semantics verbatim.
  if (!broker.health.reachable || ["timed_out", "unknown", "cancelled"].includes(broker.health.state ?? "")) return {
    name: "broker", state: "inconclusive", detail: "Health response unavailable; service state is unknown.",
    next: "scout doctor --detail",
  };
  // Alive but unable to write: every send fails while health still says ok.
  const journalWrites = broker.health.storage?.journal;
  if (broker.health.ok && journalWrites?.state === "failing") return {
    name: "broker", state: "impaired",
    detail: brief(`Broker is up but journal writes are failing (${journalWrites.code ?? journalWrites.error}); messages will not be recorded.`),
    next: journalWrites.code === "ENOSPC" ? "Free disk space; writes resume on their own." : NEXT_DETAIL,
  };
  return {
    name: "broker", state: broker.health.ok ? "working" : "impaired",
    detail: broker.health.ok ? "Broker health responded OK." : "Broker responded with unhealthy status.",
    ...(!broker.health.ok ? { next: "scout doctor --detail" } : {}),
  };
}

export function doctorNativeCheck(report: NativeScoutdDoctorReport): DoctorCheck {
  if (report.notApplicableDetail) return {
    name: "native", state: "working", detail: report.notApplicableDetail,
  };
  if (!report.available || report.error || !report.status) return {
    name: "native", state: "inconclusive", detail: "Native diagnostics unavailable; daemon state is unknown.", next: NEXT_DETAIL,
  };
  const freshness = report.status.runtimeFreshness;
  if (["timed_out", "unknown", "cancelled"].includes(report.status.healthState ?? "") && freshness?.state !== "stale") return {
    name: "native", state: "inconclusive", detail: "Native health check was inconclusive; daemon readiness is unknown.", next: NEXT_DETAIL,
  };
  const impaired = report.status.healthOk === false && report.status.reachable === true
    || freshness?.state === "stale" || report.warnings.length > 0;
  return { name: "native", state: impaired ? "impaired" : report.status.healthOk === true ? "working" : "inconclusive",
    detail: impaired ? `Native diagnostics: ${freshness?.state === "stale" ? "runtime is stale" : "service health or warnings need attention"}.`
      : report.status.healthOk === true ? "Native daemon reports healthy service." : "Native health has not been confirmed.",
    ...(impaired || report.status.healthOk !== true ? { next: NEXT_DETAIL } : {}),
  };
}

export function doctorMeshBridgeCheck(
  supportDirectory: string,
  rendezvousUrl?: string,
  mode: "host-credential" | "external" | "disabled" = "host-credential",
  extensionProbe?: {
    enabled: boolean;
    extension: MeshBridgeExtension;
    expectedDigest: string | null;
    overrideBin?: string | null;
  },
): DoctorCheck {
  // Launch config remains relevant to the bridge even when presence uses another auth path.
  const report = inspectMeshBridgeCredentialConfig(supportDirectory, mode === "host-credential" ? rendezvousUrl : undefined);
  const detail = mode === "disabled" ? `Rendezvous publishing disabled. ${report.detail}`
    : mode === "external" ? `Rendezvous uses environment authentication or anonymous mode; host credential audience not checked. ${report.detail}`
    : report.detail;
  if (!report.ok) {
    return {
      name: "mesh-bridge",
      state: "impaired",
      detail,
      next: mode === "host-credential"
        ? "Remove unsupported dir from mcp-bridge.json; use the issuer origin or the default relay/rendezvous pair, then run scout mesh bridge connect."
        : "Repair unsupported fields in mcp-bridge.json before starting the bridge; host credential audience is not selected.",
    };
  }
  if (extensionProbe && !extensionProbe.overrideBin) {
    if (extensionProbe.enabled && extensionProbe.extension.state !== "ready") {
      return {
        name: "mesh-bridge",
        state: "impaired",
        detail: brief(`${detail} Cloud MCP bridge is enabled, but the mesh extension is ${extensionProbe.extension.state}.`),
        next: "scout setup",
      };
    }
    if (
      extensionProbe.extension.state === "ready"
      && extensionProbe.expectedDigest
      && extensionProbe.extension.digest !== extensionProbe.expectedDigest
    ) {
      return {
        name: "mesh-bridge",
        state: "impaired",
        detail: brief(
          `${detail} Installed mesh extension (${extensionProbe.extension.digest.slice(0, 12)}) does not match this Scout CLI build (${extensionProbe.expectedDigest.slice(0, 12)}).`,
        ),
        next: "scout update",
      };
    }
  }
  return { name: "mesh-bridge", state: "working", detail };
}

/** A newly minted identity stays called out for this long. */
export const NEW_MESH_IDENTITY_NOTICE_MS = 14 * 24 * 60 * 60 * 1_000;

/** One stable mesh identity per host (see resolveNodeIdentityHome). Read-only. */
export function doctorMeshIdentityCheck(report: NodeIdentityInspection, now = Date.now()): DoctorCheck {
  const name = "mesh-identity";
  if (report.error) return {
    name, state: "impaired", detail: brief(`Mesh identity unreadable: ${report.error}`),
    next: "Repair the identity file; moving it aside mints a new key that every peer must re-approve.",
  };
  if (!report.path) return {
    name, state: "working", detail: "No mesh identity yet; the broker creates one when it first starts.",
  };
  const key = report.fingerprint ?? "unknown key";
  if (report.conflictingLegacyFiles.length) return {
    name, state: "impaired",
    detail: brief(`This host signs as ${key}, but ${report.conflictingLegacyFiles.join(", ")} holds a different key. `
      + "Peers that enrolled the other key will refuse this host."),
    next: "Re-approve this host on its peers (scout mesh enroll); keep only one key.",
  };
  if (report.pendingAdoption) return {
    name, state: "working",
    detail: brief(`Mesh identity ${key} is still in a legacy store (${report.path}); it moves to ${report.home.directory} at the next broker start.`),
  };
  if (report.origin?.reason === "new" && now - report.origin.at < NEW_MESH_IDENTITY_NOTICE_MS) return {
    name, state: "working",
    detail: brief(`This host has a new mesh identity ${key} (created ${new Date(report.origin.at).toISOString()}); peers must re-approve it.`),
  };
  return { name, state: "working", detail: brief(`Mesh identity ${key} in ${report.home.directory}.`) };
}

/**
 * Which machines run another Scout build than this one. Drift is reported, not
 * failed: machines on nearby releases work together, and an update is the
 * operator's choice. A machine that did not answer is counted, never guessed at.
 */
export function doctorMeshVersionsCheck(overview: ScoutMeshOverview | null, error?: string): DoctorCheck {
  const name = "mesh-versions" as const;
  if (!overview) return { name, state: "inconclusive", detail: brief(`Other machines' builds could not be read${error ? `: ${error}` : ""}.`), next: "scout hosts" };
  const here = overview.localBuild ? formatScoutNodeBuild(overview.localBuild, { commit: true }) : "unknown";
  const runs = here === "unknown" ? "This runtime does not say which Scout it runs." : `This runtime runs Scout ${here}.`;
  const peers = overview.machines.filter((machine) => !machine.local);
  if (peers.length === 0) return { name, state: "working", detail: `${runs} No other machines in the mesh.` };
  const drifted = peers.filter((machine) => machine.drift && isScoutBuildMismatch(machine.drift));
  const matching = peers.filter((machine) => machine.drift === "match").length;
  const unknown = peers.length - drifted.length - matching;
  const list = drifted.slice(0, 4).map((machine) =>
    `${machine.host} ${machine.drift} (${formatScoutNodeBuild(required(machine.build, "machine.build"), { commit: machine.drift === "different" })})`).join(", ");
  const update = [
    drifted.some((machine) => machine.drift === "ahead") ? "here" : "",
    drifted.some((machine) => machine.drift === "behind") ? "on each machine that is behind" : "",
  ].filter(Boolean).join(" and ");
  return {
    name, state: "working",
    detail: brief([
      runs,
      drifted.length ? `Drift: ${list}${drifted.length > 4 ? ` and ${drifted.length - 4} more` : ""}.` : "",
      update ? `Run \`scout update\` ${update}.` : "",
      matching ? `${matching} match${matching === 1 ? "es" : ""}.` : "",
      unknown ? `${unknown} unknown (no answer, or no build reported).` : "",
    ].filter(Boolean).join(" ")),
  };
}

/** Verify that the CLI and installed runtime service point at the same store directory. Read-only. */
export function doctorStoreCheck(input: {
  env?: NodeJS.ProcessEnv;
  resolution?: SharedMcpSupportResolution;
} = {}): DoctorCheck {
  const env = input.env ?? process.env;
  const resolution = input.resolution ?? resolveSharedMcpSupportDirectories({ env });
  const source = resolution.serviceSupportSource ? ` (${resolution.serviceSupportSource})` : "";
  if (resolution.mismatch && resolution.serviceSupportDirectory) {
    return {
      name: "store",
      state: "impaired",
      detail: brief(
        `Store directory mismatch: CLI uses ${resolution.cliSupportDirectory}, `
        + `but service${source} uses ${resolution.serviceSupportDirectory}.`,
      ),
      next: `Align OPENSCOUT_SUPPORT_DIRECTORY in the service definition with ${resolution.cliSupportDirectory} before restarting the runtime.`,
    };
  }
  if (resolution.serviceSupportDirectory) {
    return {
      name: "store",
      state: "working",
      detail: brief(`CLI and service use ${resolution.cliSupportDirectory}${source}.`),
    };
  }
  return {
    name: "store",
    state: "working",
    detail: brief(`CLI uses ${resolution.cliSupportDirectory} (no service store definition found to compare).`),
  };
}

export async function doctorSharedMcpCheck(input: {
  env?: NodeJS.ProcessEnv;
  resolution?: SharedMcpSupportResolution;
  probeServer?: (port: number) => Promise<SharedMcpListenerProbe>;
} = {}): Promise<DoctorCheck> {
  const env = input.env ?? process.env;
  const resolution = input.resolution ?? resolveSharedMcpSupportDirectories({ env });
  const probeFn = (port: number, dir: string) => input.probeServer?.(port) ?? probeSharedMcpServer(port, 1_000, dir);

  if (resolution.mismatch && resolution.serviceSupportDirectory) {
    const cliOptIn = readSharedMcpOptIn(resolution.cliSupportDirectory);
    const serviceOptIn = readSharedMcpOptIn(resolution.serviceSupportDirectory);
    const activeOptIn = serviceOptIn ?? cliOptIn;
    const activeDir = serviceOptIn ? resolution.serviceSupportDirectory : resolution.cliSupportDirectory;
    const dirs = `CLI ${resolution.cliSupportDirectory} vs service ${resolution.serviceSupportDirectory}`;
    if (activeOptIn?.state === "on") {
      const probe = await probeFn(activeOptIn.port, activeDir);
      const listener = probe.reachable
        ? `listener reachable at ${activeOptIn.url}`
        : `no listener at ${activeOptIn.url} (${probe.error ?? "unreachable"})`;
      return {
        name: "shared-mcp",
        state: "impaired",
        detail: `State directory mismatch (${dirs}); opt-in on disk at ${sharedMcpOptInPath(activeDir)} ("on"), ${listener}.`,
        next: "scout mcp install --shared --dry-run",
      };
    }
    return {
      name: "shared-mcp",
      state: "impaired",
      detail: `State directory mismatch (${dirs}); shared MCP opt-in is off.`,
      next: "scout doctor --detail",
    };
  }

  const optIn = readSharedMcpOptIn(resolution.effectiveSupportDirectory);
  if (!optIn) {
    return {
      name: "shared-mcp",
      state: "working",
      detail: "Shared MCP is off (per-session stdio MCP).",
    };
  }
  const probe = await probeFn(optIn.port, resolution.effectiveSupportDirectory);
  const optInPath = sharedMcpOptInPath(resolution.effectiveSupportDirectory);
  if (optIn.state === "draining") {
    return {
      name: "shared-mcp",
      state: "working",
      detail: `Shared MCP opt-in (${optInPath}) is draining at ${optIn.url} (listener ${probe.reachable ? "still up" : "stopped"}).`,
    };
  }
  if (probe.reachable) {
    return {
      name: "shared-mcp",
      state: "working",
      detail: `Shared MCP listening at ${optIn.url} (profile: ${probe.profile ?? optIn.profile ?? "default"}; opt-in: ${optInPath}).`,
    };
  }
  return {
    name: "shared-mcp",
    state: "impaired",
    detail: `Shared MCP opt-in on disk (${optInPath}) says "on", but no listener answered at ${optIn.url} (${probe.error ?? "unreachable"}).`,
    next: "scout mcp install --shared --dry-run",
  };
}

/**
 * Scout 0.7.2 post-quantum posture: impaired when the classical emergency
 * switch is on or a classical-only peer was refused (with its upgrade), and
 * inconclusive when the runtime predates the report.
 */
export function doctorPostQuantumCheck(
  listing: MeshTrustedPeerListing | null,
  error?: string,
): DoctorCheck {
  const name = "post-quantum" as const;
  if (!listing) return { name, state: "inconclusive", detail: brief(`Trusted peers unavailable${error ? `: ${error}` : ""}.`), next: "scout mesh doctor" };
  const pq = listing.postQuantum;
  if (!pq) return { name, state: "inconclusive", detail: "The runtime does not report a post-quantum posture.", next: "scout update" };
  const missing = postQuantumWarnings({
    ...pq,
    peersWithoutPqKey: listing.peers.filter((peer) => !peer.revokedAt && peer.postQuantum === false).map((peer) => peer.label),
  });
  if (!pq.strict) {
    return { name, state: "impaired", detail: brief(missing[0]), next: `unset ${pq.classicalAllowedBy?.split("=")[0] ?? "OPENSCOUT_ALLOW_CLASSICAL_CRYPTO"} and restart Scout once every peer runs a post-quantum Scout release` };
  }
  if (pq.refusals.length > 0) {
    return { name, state: "impaired", detail: brief(pq.refusals[0].message + (pq.refusals.length > 1 ? ` (+${pq.refusals.length - 1} more)` : "")), next: "scout mesh doctor" };
  }
  return {
    name, state: "working",
    detail: brief(`Post-quantum only: mesh TLS ${pq.meshTlsGroups ?? "X25519MLKEM768"}, hybrid ML-DSA-65 signatures, pairing, push and hub; classical-only peers are refused.${missing.length ? " " + missing.join(" ") : ""}`),
  };
}

/**
 * The host inventory as one check. Retired remnants, stale processes and
 * broken installs are impaired; drift (a duplicate copy, a service definition
 * naming another support directory) is reported but does not impair; an
 * otherwise clean inventory with a probe that could not answer is inconclusive.
 */
export function doctorHostCheck(inventory: HostInventory): DoctorCheck {
  const name = "host" as const;
  const next = "scout doctor --host";
  const counts = new Map<string, number>();
  for (const finding of inventory.findings) counts.set(finding.verdict, (counts.get(finding.verdict) ?? 0) + 1);
  const tally = [...counts].map(([verdict, count]) => `${count} ${verdict}`).join(", ");
  const parts = (["runtime", "desktop", "computer"] as const)
    .map((id) => inventory.facets[id])
    .filter((facet) => facet.install !== "not-applicable")
    .map((facet) => `${facet.id} ${facet.install}${facet.run === "running" || facet.run === "idle" ? `/${facet.run}` : ""}`)
    .join(", ");
  const first = inventory.findings.find((finding) => finding.verdict === inventory.verdict);
  if (inventory.verdict === "attention" || inventory.verdict === "stale-process" || inventory.verdict === "retired-present") {
    return { name, state: "impaired", detail: brief(`Host ${inventory.verdict} (${tally}): ${first?.message ?? ""}`), next };
  }
  if (!inventory.complete) {
    return { name, state: "inconclusive", detail: brief(`Host inventory incomplete; could not inspect ${inventory.unknown.join(", ") || "the managed-installs ledger"}. ${parts}.`), next };
  }
  if (inventory.verdict === "drift") {
    return { name, state: "working", detail: brief(`Host drift (${tally}): ${first?.message ?? ""}`), next };
  }
  return { name, state: "working", detail: brief(`Host parts consistent: ${parts}.`) };
}

/** Internal read-only worker. Never routes through startup maintenance. */
type HarnessWiring = {
  host: ScoutMcpInstallHost;
  status: "plugin" | "mcp" | "duplicate" | "missing" | "invalid" | "legacy";
  next?: string;
};

export function doctorWiredCheck(env: NodeJS.ProcessEnv, resolve = resolveHostPath): DoctorCheck {
  const harnesses: HarnessWiring[] = [];
  for (const host of ALL_AUTO_MCP_HOSTS) {
    const path = resolve(host, env);
    const plugin = inspectScoutPlugins(host, env);
    if (!path && !plugin.installed) continue;
    try {
      const direct = path ? directScoutServers(host, path, env) : 0;
      if (plugin.providers + direct > 1) {
        harnesses.push({ host, status: "duplicate", next: plugin.advice || "Keep only one Scout MCP registration." });
      } else if (plugin.legacy) {
        harnesses.push({ host, status: "legacy", next: plugin.advice });
      } else if (plugin.providers || direct) {
        harnesses.push({ host, status: plugin.providers ? "plugin" : "mcp" });
      } else {
        harnesses.push({ host, status: "missing", next: `scout setup ${host}` });
      }
    } catch {
      harnesses.push({ host, status: "invalid", next: `Check ${host} MCP configuration syntax.` });
    }
  }
  // Connecting a detected host is optional. Only broken registrations impair readiness.
  const failed = harnesses.find(item => item.status === "duplicate" || item.status === "legacy" || item.status === "invalid");
  const connected = harnesses.filter(item => item.status === "plugin" || item.status === "mcp").length;
  return { name: "wired", harnesses, state: failed ? "impaired" : "working",
    detail: `${connected} of ${harnesses.length} detected MCP hosts wired.`,
    ...(failed ? { next: failed.next } : {}) };
}

export async function collectDoctorCheck(name: DoctorCheckName, context: ScoutCommandContext): Promise<DoctorCheck> {
  switch (name) {
    case "wired": return doctorWiredCheck(context.env);
    case "store": {
      return doctorStoreCheck({ env: context.env });
    }
    case "mesh-bridge": {
      // Use the publisher's real selection rules; constructing its credential source does not read a secret.
      const supportDirectory = resolveOpenScoutSupportPaths().supportDirectory;
      const config = resolveMeshRendezvousPublishConfig(context.env);
      const desired = resolveMeshBridgeDesiredState({ supportDirectory, env: context.env });
      const manifest = loadHostManifest();
      return doctorMeshBridgeCheck(
        supportDirectory,
        config?.url,
        !config ? "disabled" : config.hostCredential ? "host-credential" : "external",
        {
          enabled: desired.run || desired.reason === "legacy-launch-agent",
          extension: resolveMeshBridgeExtension(context.env),
          expectedDigest: manifest.bundledExtensions.mesh?.treeDigest ?? null,
          overrideBin: context.env.OPENSCOUT_MESH_BRIDGE_BIN?.trim() || null,
        },
      );
    }
    case "mesh-identity": {
      return doctorMeshIdentityCheck(inspectNodeIdentity({ env: context.env }));
    }
    case "mesh-versions": {
      try {
        const { loadScoutMeshOverview } = await import("../lib/core/mesh/overview.ts");
        return doctorMeshVersionsCheck(await loadScoutMeshOverview({ askCheck: false }));
      } catch (error) {
        return doctorMeshVersionsCheck(null, error instanceof Error ? error.message : String(error));
      }
    }
    case "shared-mcp": {
      return doctorSharedMcpCheck({ env: context.env });
    }
    case "broker": {
      const completion = assessCoreSetupCompletion({ report: await loadScoutCoreReport({ env: context.env }) });
      return { name, state: completion.outcome === "failed" ? "impaired" : completion.outcome === "complete" ? "working" : "inconclusive",
        detail: brief(completion.headline + " " + completion.report.service.checks.filter(check => check.state !== "working").map(check => check.detail).join(" ")),
        ...(completion.outcome === "complete" ? {} : { next: NEXT_DETAIL }) };
    }
    case "native": {
      const report = await loadNativeScoutdDoctorReport({ env: context.env });
      return doctorNativeCheck(report);
    }
    case "runtimes": {
      const catalog = await loadHarnessCatalogSnapshot({ localOnly: true });
      const ready = catalog.entries.filter(entry => entry.readinessReport.binaryPath);
      return { name, state: ready.length ? "working" : "inconclusive",
        detail: `${ready.length} of ${catalog.entries.length} coding-agent executables found; sign-in and execution readiness not checked.`,
        ...(!ready.length ? { next: "scout runtimes" } : {}),
      };
    }
    case "post-quantum": {
      try {
        return doctorPostQuantumCheck(await readMeshTrustedPeers(resolveScoutBrokerUrl()));
      } catch (error) {
        return doctorPostQuantumCheck(null, error instanceof Error ? error.message : String(error));
      }
    }
    case "host": {
      const { loadHostInventory } = await import("../lib/host/inventory.ts");
      return doctorHostCheck(await loadHostInventory({ env: context.env, cwd: context.cwd }));
    }
    case "probes": {
      const report = await loadSystemProbeDoctorReport({ repoRoot: context.cwd });
      const unhealthy = report.families.filter(family => family.status === "failed");
      const unknown = report.families.filter(family => family.status === "empty" || family.status === "stale");
      return { name, state: unhealthy.length || report.warnings.length ? "impaired" : report.families.length && !unknown.length ? "working" : "inconclusive",
        detail: `${report.families.length} probe families observed; ${unhealthy.length} failed, ${unknown.length} inconclusive, ${report.warnings.length} warnings.`,
        ...(unhealthy.length || report.warnings.length || unknown.length || !report.families.length ? { next: NEXT_DETAIL } : {}),
      };
    }
  }
}

export function doctorWorkerCommand(execPath = process.execPath, scriptPath = process.argv[1]): string[] {
  // Bun's compiled executable has a virtual entry point. Source and packaged
  // JS entry points instead need to be passed back to the Bun executable.
  return scriptPath && !scriptPath.includes("/$bunfs/") ? [execPath, scriptPath] : [execPath];
}

/** Process isolation bounds even synchronous dependency probes. Only this
 * diagnostic's process group is stopped; no existing service is touched. */
export async function runDoctorCheck(
  name: DoctorCheckName,
  input: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; command?: string[]; signal?: AbortSignal },
): Promise<DoctorCheck> {
  const command = input.command ?? [...doctorWorkerCommand(), "__doctor-check", name];
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), {
      cwd: input.cwd, env: input.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    let stdout = "";
    let settled = false;
    const stop = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* already reaped */ }
    };
    const finish = (result: DoctorCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off("exit", stop);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      input.signal?.removeEventListener("abort", cancel);
      stop();
      resolve(result);
    };
    const interrupt = () => { stop(); process.exit(130); };
    const terminate = () => { stop(); process.exit(143); };
    process.once("exit", stop);
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    const timer = setTimeout(() => finish({ name, state: "inconclusive",
      detail: `No result within ${(input.timeoutMs ?? DOCTOR_CHECK_TIMEOUT_MS) / 1000}s; service state is unknown.`,
      next: "Retry scout doctor; use scout doctor --detail if it persists.",
    }), input.timeoutMs ?? DOCTOR_CHECK_TIMEOUT_MS);
    // A caller that no longer needs the result stops the check, so it does not hold the process open.
    const cancel = () => finish({ name, state: "inconclusive", detail: "Check stopped before it finished.", next: NEXT_DETAIL });
    if (input.signal?.aborted) cancel();
    else input.signal?.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", data => {
      stdout += data.toString();
      if (stdout.length > 1_048_576) finish({ name, state: "inconclusive", detail: "Diagnostic output exceeded its limit.", next: NEXT_DETAIL });
    });
    child.stderr.resume();
    child.on("error", () => finish({ name, state: "inconclusive", detail: "Diagnostic could not start.", next: NEXT_DETAIL }));
    child.on("close", code => {
      if (settled) return;
      try {
        const result = JSON.parse(stdout) as DoctorCheck;
        if (code !== 0 || result.name !== name || !["working", "impaired", "inconclusive"].includes(result.state) || typeof result.detail !== "string") throw new Error("invalid result");
        finish(result);
      } catch {
        finish({ name, state: "inconclusive", detail: "Diagnostic failed to return a valid result; service state is unknown.", next: NEXT_DETAIL });
      }
    });
  });
}

export function renderDoctorCheck(check: DoctorCheck): string {
  const head = `${check.state === "working" ? "OK" : check.state === "impaired" ? "FAIL" : "?"} ${check.name}: ${brief(check.detail)}`;
  if (check.harnesses) {
    return [head, ...check.harnesses.map(item =>
      `  ${item.host}: ${item.status}${item.next ? " - " + item.next : ""}`)].join("\n");
  }
  if (check.state !== "working" && check.next) {
    return `${head}\n  → ${brief(check.next)}`;
  }
  return head;
}

export function renderDoctorAssessment(checks: DoctorCheck[], bunSupported = true): string {
  const working = checks.filter(check => check.state === "working");
  const impaired = checks.filter(check => check.state === "impaired");
  const unknown = checks.filter(check => check.state === "inconclusive");
  const assessment = assessDoctorChecks(checks, bunSupported);
  const next = checks.find(check => check.name === "broker" && check.state !== "working")?.next
    ?? impaired.find(check => check.next)?.next ?? unknown.find(check => check.next)?.next;
  return [
    `Assessment: ${assessment} — ${working.length} working, ${impaired.length} impaired, ${unknown.length} inconclusive.`,
    `Works: ${working.map(check => check.name).join(", ") || "none confirmed"}.`,
    ...(impaired.length ? [`Impaired: ${impaired.map(check => check.name).join(", ")}.`] : []),
    ...(unknown.length ? [`Inconclusive: ${unknown.map(check => check.name).join(", ")} (not a confirmed failure).`] : []),
    "Scope: core only; private app readiness was not checked. Core availability is the broker row, not the optional diagnostics.",
    `Next: ${next ?? "scout who — find agents to work with."}`,
    "Inventory and paths: scout doctor --detail. Machine-readable: scout doctor --json.",
  ].join("\n");
}
