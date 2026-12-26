import {
  hasPairingLease, pairingDemand, pairingIdleGraceMs, pairingPolicy,
  publishPairingExecution, resolveScoutPairingSupervisorPaths, type PairingExecution,
} from "@openscout/runtime/pairing-supervisor";
import { createAccountAdmission, type AdmitAccountDevice } from "./runtime/account-admission.ts";
import { isLoopbackScoutAddress } from "../../pairing-request-trust.ts";
import { bonjourNameRecord, pairingComputerName, startScoutPairLanBeacon, type ScoutPairLanBeacon } from "../../pairing-lan-beacon.ts";
import {
  resolvedPairingConfig,
} from "./runtime/config.ts";
import { directNetworkingEnabled } from "@openscout/runtime/mesh";
import { spawn, type ChildProcess } from "node:child_process";
import { renderQRCode } from "./runtime/bridge/qr.ts";
import { startPairingRendezvousPublisher } from "./runtime/rendezvous.ts";
import { startManagedRelay, type StartedManagedRelay } from "./runtime/relay-runtime.ts";
import {
  clearPairingRuntimePid,
  clearStalePairingRuntimeFiles,
  createPairingRuntimeSnapshot,
  isProcessRunning,
  readPairingRuntimePid,
  writePairingRuntimePid,
  writePairingRuntimeSnapshot,
  type PairingRuntimeSnapshot,
  type PairingRuntimeStatus,
} from "./runtime/runtime-state.ts";
import {
  bytesToHex,
  loadOrCreateIdentity,
  trustedPeerCount,
} from "./runtime/security.ts";
import {
  startPairingRuntime,
  type PairingRuntimeRelayEndpoint,
  type StartedPairingRuntime,
} from "./runtime/runtime.ts";
import type { MeshRendezvousPublisher } from "@openscout/runtime";

const SCOUT_PAIR_RESTART_DELAY_MS = 2_000;
const SCOUT_PAIR_PARENT_WATCH_INTERVAL_MS = 5_000;
const BONJOUR_SERVICE_TYPE = "_oscout-pair._tcp";

type PairingRuntimeControllerState = {
  current: PairingRuntimeSnapshot;
  restartTimer: ReturnType<typeof setTimeout> | null;
  parentWatchTimer: ReturnType<typeof setInterval> | null;
  accountHeartbeatTimer: ReturnType<typeof setInterval> | null;
  admitAccountDevice: AdmitAccountDevice;
  intentionalStop: boolean;
  shuttingDown: boolean;
  runtime: StartedPairingRuntime | null;
  relay: StartedManagedRelay | null;
  bonjour: BonjourAdvertisement | null;
  rendezvousPublisher: MeshRendezvousPublisher | null;
  lanBeacon: ScoutPairLanBeacon | null;
};

type BonjourAdvertisement = {
  stop: () => void;
};

export async function runPairingRuntimeController(): Promise<void> {
  clearStalePairingRuntimeFiles();

  const existingPid = readPairingRuntimePid();
  if (existingPid && existingPid !== process.pid && isProcessRunning(existingPid)) {
    console.error(`Scout pairing runtime controller is already running (pid ${existingPid}).`);
    process.exit(1);
  }

  writePairingRuntimePid(process.pid);

  const state: PairingRuntimeControllerState = {
    current: writePairingRuntimeSnapshot(createPairingRuntimeSnapshot(
      { pid: process.pid },
      {
        status: "starting",
        statusLabel: "Starting",
        statusDetail: "Launching Scout pair mode.",
        connectedPeerFingerprint: null,
        relay: null,
        pairing: null,
      },
    )),
    restartTimer: null,
    parentWatchTimer: null,
    accountHeartbeatTimer: null,
    admitAccountDevice: createAccountAdmission(),
    intentionalStop: false,
    shuttingDown: false,
    runtime: null,
    relay: null,
    bonjour: null,
    rendezvousPublisher: null,
    lanBeacon: null,
  };

  const paths = resolveScoutPairingSupervisorPaths();
  let execution: PairingExecution | undefined;
  function report(next: PairingExecution) {
    if (next === execution) return;
    publishPairingExecution(next, paths);
    execution = next;
  }
  let monitor: ReturnType<typeof setInterval> | undefined;
  const shutdown = async () => {
    if (state.shuttingDown) {
      return;
    }
    state.shuttingDown = true;
    clearInterval(monitor);
    state.intentionalStop = true;
    clearRuntimeControllerTimers(state);
    clearParentWatchTimer(state);
    await stopControlledPairingRuntime(state);
    writeCurrent(state, {
      status: "stopped",
      statusLabel: "Stopped",
      statusDetail: "Scout pair mode is stopped.",
      connectedPeerFingerprint: null,
      relay: null,
      pairing: null,
      childPid: null,
    });
    clearPairingRuntimePid();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  startParentProcessWatch(state, () => void shutdown());

  report("starting");
  await startControlledPairingRuntime(state);
  if (state.runtime) report("listening");
  if (!readParentProcessId() || state.shuttingDown) return;

  const { hasLiveActivityPushTokens } = await import("@openscout/runtime/mobile-push");
  let quietSince = 0;
  let generation = -1;
  const grace = pairingIdleGraceMs();
  async function reconcile() {
    const sample = state.runtime?.sampleIdle();
    const busy = sample?.busy || sample?.window;
    if (state.runtime) report(busy ? "active" : "listening");
    if (busy || await pairingDemand(paths, hasLiveActivityPushTokens)) {
      quietSince = 0;
      return;
    }
    if (state.shuttingDown || pairingPolicy(paths) !== "automatic") return;
    if (!quietSince || generation !== (sample?.generation ?? -1)) {
      generation = sample?.generation ?? -1;
      quietSince = Date.now();
    }
    if (Date.now() - quietSince < grace || (sample && !sample.drained)) return;
    // Publish before the final lease check. A racing opener either holds a
    // ticket we see here, or waits for the replacement listener.
    report("draining");
    if (hasPairingLease(paths.rootDir)) {
      quietSince = 0;
      if (state.runtime) report("listening");
      return;
    }
    await shutdown();
  }
  monitor = setInterval(() => {
    void reconcile().catch(error => {
      quietSince = 0;
      console.warn("[pairing] idle check failed", error);
    });
  }, Math.min(2_000, grace));
  monitor.unref();
}

class PairingTransportUnconfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingTransportUnconfiguredError";
  }
}

async function startControlledPairingRuntime(state: PairingRuntimeControllerState): Promise<void> {
  clearRuntimeControllerTimers(state);
  await stopControlledPairingRuntime(state);

  const config = resolvedPairingConfig();
  const relayPort = config.port + 1;
  const resolvedRelayUrl = config.relay?.trim() || null;
  const directNetworking = directNetworkingEnabled();
  const identity = loadOrCreateIdentity();
  const publicKeyHex = bytesToHex(identity.publicKey);

  writeCurrent(state, {
    status: "starting",
    statusLabel: "Starting",
    statusDetail: "Launching Scout pair mode.",
    connectedPeerFingerprint: null,
    relay: null,
    pairing: null,
    childPid: null,
  });

  const emitStatus = createStatusWriter(state);

  try {
    let managedRelay: StartedManagedRelay | null = null;
    if (directNetworking) {
      try {
        managedRelay = await startManagedRelay(relayPort);
      } catch (error) {
        if (!resolvedRelayUrl) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[pairing] managed relay unavailable; continuing with configured relay: ${detail}`);
      }
    } else if (!resolvedRelayUrl) {
      throw new PairingTransportUnconfiguredError("Hosted pairing relay is not configured and direct networking is disabled.");
    }
    state.relay = managedRelay;

    const relayEndpoints: PairingRuntimeRelayEndpoint[] = [
      ...(resolvedRelayUrl
        ? [{
          relayUrl: resolvedRelayUrl,
          advertisedRelayUrl: resolvedRelayUrl,
        }]
        : []),
      ...(managedRelay
        ? [{
          relayUrl: managedRelay.connectUrl ?? managedRelay.relayUrl,
          advertisedRelayUrl: managedRelay.relayUrl,
          fallbackRelayUrls: managedRelay.fallbackRelayUrls,
        }]
        : []),
    ];
    const advertisedRelayUrls = dedupeRelayUrls(relayEndpoints.flatMap((endpoint) => [
      endpoint.advertisedRelayUrl ?? endpoint.relayUrl,
      ...(endpoint.fallbackRelayUrls ?? []),
    ]));
    const activeRelayUrl = advertisedRelayUrls[0] ?? null;
    if (!activeRelayUrl || relayEndpoints.length === 0) {
      throw new Error("Scout pairing relay URL is not configured.");
    }

    let bonjour: BonjourAdvertisement | null = null;
    bonjour = directNetworking && managedRelay
      ? startBonjourRelayAdvertisement({
          port: relayPort,
          name: await pairingComputerName(),
          relayUrl: managedRelay.relayUrl,
          fallbackRelayUrls: [managedRelay.relayUrl, ...advertisedRelayUrls],
          publicKeyHex,
          webPort: config.port,
          onUnavailable: () => {
            if (state.bonjour === bonjour) {
              state.bonjour = null;
              writeCurrent(state, {});
            }
          },
        })
      : null;
    state.bonjour = bonjour;

    state.runtime = await startPairingRuntime({
      relayEndpoints,
      admitAccountDevice: state.admitAccountDevice,
      onPairingOpportunity(payload) {
        writeCurrent(state, {pairing: payload ? {
          relay: payload.relay, fallbackRelays: payload.fallbackRelays,
          room: payload.room, publicKey: payload.publicKey, expiresAt: payload.expiresAt,
          qrArt: renderQRCode(payload), qrValue: JSON.stringify(payload),
        } : null});
      },
      relayEvents: {
        onConnecting(detail) {
          emitStatus("connecting", `Connecting to ${detail?.relayUrl ?? activeRelayUrl}`);
        },
        onConnected({ room }) {
          emitStatus("connected", `Relay room ${room} is ready`);
        },
        onPaired({ remotePublicKey }) {
          emitStatus("paired", `Secure peer connected (${bytesToHex(remotePublicKey).slice(0, 16)}...)`, {
            connectedPeerFingerprint: bytesToHex(remotePublicKey).slice(0, 16),
          });
        },
        onReconnectScheduled({ delayMs }) {
          emitStatus("connecting", `Connection lost. Retrying in ${Math.max(1, Math.round(delayMs / 1000))}s.`);
        },
      },
    });

    const payload = state.runtime.qrPayload;
    if (!payload) {
      throw new Error("Scout pairing runtime did not produce a QR payload.");
    }

    writeCurrent(state, {
      status: "connecting",
      statusLabel: "Connected",
      statusDetail: "Trusted peers can reconnect. Start pairing to show a new QR.",
      connectedPeerFingerprint: null,
      relay: activeRelayUrl,
      // Daemon startup/restart is reconnect-only. Local QR control opens a window.
      pairing: null,
      childPid: null,
    }, {
      identityFingerprint: publicKeyHex.slice(0, 16),
      trustedPeerCount: trustedPeerCount(),
    });

    state.rendezvousPublisher = startPairingRendezvousPublisher(() => state.current);
    // Account discovery has its own short lease. QR consent remains explicit,
    // null at startup and independently cancellable/rotatable.
    state.accountHeartbeatTimer = setInterval(() => {
      try { writeCurrent(state, {}); }
      catch (error) { console.warn("[pairing] account discovery lease not renewed", error); }
    }, 30_000);
    state.accountHeartbeatTimer.unref?.();
    // Remote-relay hosts still advertise the core's real /pair listener only when direct networking is enabled.
    state.lanBeacon = directNetworking
      ? startScoutPairLanBeacon(() => Boolean(state.bonjour), { webPort: state.runtime.config.port })
      : null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const unconfigured = error instanceof PairingTransportUnconfiguredError;
    writeCurrent(state, {
      status: unconfigured ? "stopped" : "error",
      statusLabel: unconfigured ? "Unconfigured" : "Error",
      statusDetail: detail,
      connectedPeerFingerprint: null,
      relay: null,
      pairing: null,
      childPid: null,
    });
    if (!state.intentionalStop && !unconfigured) {
      scheduleRestart(state);
    }
  }
}

function createStatusWriter(state: PairingRuntimeControllerState) {
  return (
    status: PairingRuntimeStatus,
    detail: string | null,
    options: { connectedPeerFingerprint?: string | null } = {},
  ) => {
    const labelByStatus: Record<PairingRuntimeStatus, string> = {
      stopped: "Stopped",
      starting: "Starting",
      connecting: "Connecting",
      connected: "Connected",
      paired: "Paired",
      closed: "Closed",
      error: "Error",
    };

    writeCurrent(state, {
      status,
      statusLabel: labelByStatus[status],
      statusDetail: detail,
      connectedPeerFingerprint: options.connectedPeerFingerprint ?? null,
    });
  };
}

function scheduleRestart(state: PairingRuntimeControllerState): void {
  clearRestartTimer(state);
  state.restartTimer = setTimeout(() => {
    state.restartTimer = null;
    void startControlledPairingRuntime(state);
  }, SCOUT_PAIR_RESTART_DELAY_MS);
}

function clearRuntimeControllerTimers(state: PairingRuntimeControllerState): void {
  clearRestartTimer(state);
}

function startParentProcessWatch(state: PairingRuntimeControllerState, onMissingParent: () => void): void {
  const parentPid = readParentProcessId();
  if (parentPid === null) {
    return;
  }

  clearParentWatchTimer(state);
  state.parentWatchTimer = setInterval(() => {
    if (isProcessRunning(parentPid)) {
      return;
    }
    console.error(`[pairing-runtime-controller] parent ${parentPid} is gone; exiting`);
    onMissingParent();
  }, SCOUT_PAIR_PARENT_WATCH_INTERVAL_MS);
}

function readParentProcessId(): number | null {
  const rawParentPid = process.env.OPENSCOUT_PARENT_PID;
  if (!rawParentPid) {
    return null;
  }

  const parentPid = Number.parseInt(rawParentPid, 10);
  return Number.isInteger(parentPid) && parentPid > 0 && parentPid !== process.pid
    ? parentPid
    : null;
}

function clearParentWatchTimer(state: PairingRuntimeControllerState): void {
  if (state.parentWatchTimer) {
    clearInterval(state.parentWatchTimer);
    state.parentWatchTimer = null;
  }
}

function clearRestartTimer(state: PairingRuntimeControllerState): void {
  if (state.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }
}

async function stopControlledPairingRuntime(state: PairingRuntimeControllerState): Promise<void> {
  if (state.accountHeartbeatTimer) clearInterval(state.accountHeartbeatTimer);
  state.accountHeartbeatTimer = null;
  state.lanBeacon?.stop();
  state.lanBeacon = null;
  try {
    state.rendezvousPublisher?.stop();
  } catch {
    // noop
  }
  try {
    state.bonjour?.stop();
  } catch {
    // noop
  }
  try {
    await state.runtime?.stop();
  } catch {
    // noop
  }
  try {
    state.relay?.stop();
  } catch {
    // noop
  }
  state.runtime = null;
  state.relay = null;
  state.bonjour = null;
  state.rendezvousPublisher = null;
}

function startBonjourRelayAdvertisement(input: {
  name: string | null;
  port: number;
  relayUrl: string;
  fallbackRelayUrls?: string[];
  publicKeyHex: string;
  webPort?: number;
  onUnavailable?: () => void;
}): BonjourAdvertisement | null {
  if (process.platform !== "darwin") {
    return null;
  }

  const scheme = relayScheme(input.relayUrl);
  const fingerprint = input.publicKeyHex.slice(0, 16);
  const serviceName = `OpenScout ${fingerprint}`;
  const args = [
    "-R",
    serviceName,
    BONJOUR_SERVICE_TYPE,
    "local.",
    String(input.port),
    "v=1",
    `pk=${input.publicKeyHex}`,
    `fp=${fingerprint}`,
    `scheme=${scheme}`,
    ...bonjourNameRecord(input.name),
  ];
  // Advertise the real web port so the phone hits the right `/pair` endpoint
  // instead of assuming a default — the same contract the discovery beacon uses.
  if (typeof input.webPort === "number" && input.webPort > 0) {
    args.push(`webPort=${input.webPort}`);
  }
  const routes = bonjourRelayRecord(input.fallbackRelayUrls ?? []);
  if (routes) args.push(routes);

  let processRef: ChildProcess | null = null;
  let stopping = false;
  let notifiedUnavailable = false;
  const markUnavailable = () => {
    if (notifiedUnavailable || stopping) {
      return;
    }
    notifiedUnavailable = true;
    input.onUnavailable?.();
  };
  try {
    processRef = spawn("/usr/bin/dns-sd", args, { stdio: "ignore" });
    processRef.on("error", (error) => {
      console.warn(`[pairing] bonjour advertisement failed: ${error.message}`);
      markUnavailable();
    });
    processRef.on("exit", (code, signal) => {
      processRef = null;
      if (code !== 0 && signal !== "SIGTERM") {
        console.warn(`[pairing] bonjour advertisement exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      }
      markUnavailable();
    });
    console.log(`[pairing] bonjour advertising ${serviceName} on ${BONJOUR_SERVICE_TYPE} port ${input.port}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[pairing] bonjour advertisement unavailable: ${detail}`);
    return null;
  }

  return {
    stop() {
      stopping = true;
      processRef?.kill("SIGTERM");
      processRef = null;
    },
  };
}

/** Keep only complete dialable routes that fit one DNS-SD TXT string. */
export function bonjourRelayRecord(relayUrls: string[]): string | null {
  const routes: string[] = [];
  for (const raw of dedupeRelayUrls(relayUrls)) {
    const url = URL.parse(raw);
    if (!url) continue;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
    if (!["ws:", "wss:"].includes(url.protocol) || isLoopbackScoutAddress(host)
        || ["0.0.0.0", "::"].includes(host) || /^::ffff:7f[0-9a-f]{2}:/u.test(host)
        || url.username || url.password || url.search || url.hash || raw.includes("|")) continue;
    if (Buffer.byteLength(`fallbackRelays=${[...routes, raw].join("|")}`) <= 255) routes.push(raw);
  }
  return routes.length ? `fallbackRelays=${routes.join("|")}`.replaceAll("\\", "\\\\") : null;
}

function normalizedBonjourFallbackRelayUrls(relayUrls: string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const relayUrl of relayUrls ?? []) {
    const trimmed = relayUrl.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
}

function dedupeRelayUrls(relayUrls: string[]): string[] {
  return normalizedBonjourFallbackRelayUrls(relayUrls);
}

function relayScheme(relayUrl: string): "ws" | "wss" {
  try {
    const protocol = new URL(relayUrl).protocol;
    return protocol === "wss:" ? "wss" : "ws";
  } catch {
    return relayUrl.startsWith("wss://") ? "wss" : "ws";
  }
}

function writeCurrent(
  state: PairingRuntimeControllerState,
  patch: Partial<Pick<PairingRuntimeSnapshot, "status" | "statusLabel" | "statusDetail" | "connectedPeerFingerprint" | "relay" | "pairing" | "childPid">>,
  overrides: Partial<Pick<PairingRuntimeSnapshot, "identityFingerprint" | "trustedPeerCount">> = {},
): void {
  state.current = writePairingRuntimeSnapshot({
    ...state.current,
    ...patch,
    ...overrides,
    pid: process.pid,
    childPid: patch.childPid ?? state.current.childPid ?? null,
    accountPairing: state.runtime?.accountRoom && state.runtime.qrPayload ? {
      relay: state.runtime.qrPayload.relay,
      fallbackRelays: state.runtime.qrPayload.fallbackRelays,
      accountRoom: state.runtime.accountRoom,
      publicKey: state.runtime.qrPayload.publicKey,
      expiresAt: Date.now() + 90_000,
    } : null,
    lanDiscoveryAdvertised: state.bonjour !== null,
    updatedAt: Date.now(),
  });
}
