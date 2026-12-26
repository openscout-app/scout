import {
  ensurePairingRunning, readLiveScoutPairingSupervisorPid, resolveScoutPairingSupervisorPaths,
} from "@openscout/runtime/pairing-supervisor";
import { directNetworkingEnabled } from "@openscout/runtime/mesh";
import {
  pairingPaths,
  requestLocalPairingOpportunity,
  isProcessRunning,
  readPairingRuntimeSnapshot,
  renderQRCode,
  resolvedPairingConfig,
  startPairingRuntime,
  startManagedRelay,
  trustedPeerCount,
  loadOrCreateIdentity,
  bytesToHex,
  type PairingPaths,
  type PairingQrPayload,
  type PairingRuntimeRelayEndpoint,
  type PairingRuntimeSnapshot,
} from "./runtime/index.ts";

export type ScoutPairingReadyEvent = {
  type: "pairing_ready";
  payload: PairingQrPayload;
  qrArt: string;
  relay: string;
  identityFingerprint: string;
  trustedPeerCount: number;
  config: {
    relay: string;
    workspaceRoot: string | null;
    secure: boolean;
    sessionCount: number;
    port: number;
  };
  paths: PairingPaths;
};

export type ScoutPairingStatusEvent = {
  type: "status";
  status: "connecting" | "connected" | "paired" | "closed" | "error";
  detail: string | null;
};

export type ScoutPairingEvent = ScoutPairingReadyEvent | ScoutPairingStatusEvent;

export type StartedScoutPairingSession = {
  relayUrl: string;
  managedRelay: boolean;
  stop: () => Promise<void>;
};

type ActivePairingRuntimeSnapshot = PairingRuntimeSnapshot & {
  relay: string;

};

function isActivePairingRuntimeSnapshot(snapshot: PairingRuntimeSnapshot | null): snapshot is ActivePairingRuntimeSnapshot {
  return Boolean(snapshot?.relay);
}

function createStatusEvent(
  status: ScoutPairingStatusEvent["status"],
  detail: string | null,
): ScoutPairingStatusEvent {
  return {
    type: "status",
    status,
    detail,
  };
}

export async function startScoutPairingSession(input: {
  relayUrl?: string | null;
  forceManagedRelay?: boolean;
  onEvent: (event: ScoutPairingEvent) => void;
}): Promise<StartedScoutPairingSession> {
  const config = resolvedPairingConfig();
  const paths = pairingPaths();
  const supervisor = resolveScoutPairingSupervisorPaths({ OPENSCOUT_PAIRING_HOME: paths.rootDir });
  const lease = readLiveScoutPairingSupervisorPid(supervisor.supervisorPidPath) && !input.forceManagedRelay && !input.relayUrl
    ? await ensurePairingRunning(supervisor) : null;
  const existingSnapshot = readPairingRuntimeSnapshot();
  const existingRuntimeRunning = isActivePairingRuntimeSnapshot(existingSnapshot)
    && isProcessRunning(existingSnapshot.childPid ?? existingSnapshot.pid)
    && existingSnapshot.relay;

  if (existingRuntimeRunning) {
    const opened = await requestLocalPairingOpportunity(config.port, "open").finally(() => lease?.release());
    if (!opened) throw new Error("Scout did not open a pairing opportunity.");
    const payload = opened.payload;
    const pairing = payload;
    const currentStatus: ScoutPairingStatusEvent["status"] = existingSnapshot.status === "paired"
      ? "paired"
      : existingSnapshot.status === "connected"
        ? "connected"
        : existingSnapshot.status === "closed"
          ? "closed"
          : existingSnapshot.status === "error"
            ? "error"
            : "connecting";
    input.onEvent({
      type: "pairing_ready",
      payload,
      qrArt: renderQRCode(payload),
      relay: pairing.relay,
      identityFingerprint: existingSnapshot.identityFingerprint ?? pairing.publicKey.slice(0, 16),
      trustedPeerCount: existingSnapshot.trustedPeerCount,
      config: {
        relay: existingSnapshot.relay,
        workspaceRoot: existingSnapshot.workspaceRoot,
        secure: existingSnapshot.secure,
        sessionCount: existingSnapshot.sessionCount,
        port: config.port,
      },
      paths,
    });

    if (existingSnapshot.statusDetail) {
      input.onEvent(createStatusEvent(currentStatus, existingSnapshot.statusDetail));
    }

    return {
      relayUrl: pairing.relay,
      managedRelay: false,
      async stop() {
        await requestLocalPairingOpportunity(config.port, "cancel", opened.windowId);
        input.onEvent(createStatusEvent("closed", "Scout pair view closed."));
      },
    };
  }

  if (lease) {
    lease.release();
    throw new Error("Pairing listener started without a usable relay; check pairing settings");
  }
  const identity = loadOrCreateIdentity();
  const identityFingerprint = bytesToHex(identity.publicKey).slice(0, 16);
  const pendingEvents: ScoutPairingStatusEvent[] = [];
  let ready = false;
  let runtime: Awaited<ReturnType<typeof startPairingRuntime>> | null = null;
  let relay: Awaited<ReturnType<typeof startManagedRelay>> | null = null;

  const emit = (event: ScoutPairingEvent) => input.onEvent(event);
  const emitOrQueue = (event: ScoutPairingStatusEvent) => {
    if (ready) {
      emit(event);
      return;
    }
    pendingEvents.push(event);
  };

  const resolvedRelayUrl = input.forceManagedRelay
    ? null
    : input.relayUrl?.trim() || config.relay;
  const startLocalRelay = Boolean(input.forceManagedRelay || directNetworkingEnabled());

  try {
    let managedRelay: Awaited<ReturnType<typeof startManagedRelay>> | null = null;
    if (startLocalRelay) {
      try {
        managedRelay = await startManagedRelay(config.port + 1);
      } catch (error) {
        if (!resolvedRelayUrl) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[pairing] managed relay unavailable; continuing with configured relay: ${detail}`);
      }
    } else if (!resolvedRelayUrl) {
      throw new Error("Hosted pairing relay is not configured and direct networking is disabled.");
    }
    relay = managedRelay;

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

    runtime = await startPairingRuntime({
      relayEndpoints,
      relayEvents: {
        onConnecting(detail) {
          emitOrQueue(createStatusEvent("connecting", `Connecting to ${detail?.relayUrl ?? activeRelayUrl}`));
        },
        onConnected({ room }) {
          emitOrQueue(createStatusEvent("connected", `Relay room ${room} is ready`));
        },
        onPaired({ remotePublicKey }) {
          const fingerprint = bytesToHex(remotePublicKey).slice(0, 16);
          emitOrQueue(createStatusEvent("paired", `Secure peer connected (${fingerprint}...)`));
        },
        onReconnectScheduled({ delayMs }) {
          emitOrQueue(createStatusEvent(
            "connecting",
            `Connection lost. Retrying in ${Math.max(1, Math.round(delayMs / 1000))}s.`,
          ));
        },
      },
    });

    const advertised = runtime.qrPayload;
    if (!advertised) {
      throw new Error("Scout did not produce a pairing QR payload.");
    }

    const {payload} = runtime.openPairing();
    ready = true;
    emit({
      type: "pairing_ready",
      payload,
      qrArt: renderQRCode(payload),
      relay: activeRelayUrl,
      identityFingerprint,
      trustedPeerCount: trustedPeerCount(),
      config: {
        relay: activeRelayUrl,
        workspaceRoot: config.workspaceRoot,
        secure: config.secure,
        sessionCount: config.sessions.length,
        port: config.port,
      },
      paths,
    });

    for (const event of pendingEvents) {
      emit(event);
    }

    return {
      relayUrl: activeRelayUrl,
      managedRelay: relay !== null,
      async stop() {
        emit(createStatusEvent("closed", "Scout pair mode stopped."));
        await runtime?.stop();
        relay?.stop();
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    emit(createStatusEvent("error", detail));
    await runtime?.stop().catch(() => {});
    relay?.stop();
    throw error;
  }
}

function dedupeRelayUrls(relayUrls: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const relayUrl of relayUrls) {
    const trimmed = relayUrl.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}
