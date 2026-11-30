import type { VercelBoardConnectionStatus, VercelBoardConnectRequest } from "@openscout/protocol";
import type { BrokerVercelBoardService } from "../vercel-board/service.js";
import type {
  HostedBoardObserverSpec,
  ObserverAdapter,
  ObserverState,
  ObserverStatus,
  VercelBoardObserverSpec,
} from "./types.js";

function mapBoardState(state: VercelBoardConnectionStatus["state"]): ObserverState {
  switch (state) {
    case "following":
      return "observing";
    case "connecting":
      return "starting";
    case "stopped":
      return "stopped";
    case "auth_expired":
    case "rate_limited":
    case "unreachable":
    case "transport_unavailable":
    case "not_custodian":
      return "degraded";
    default:
      return "starting";
  }
}

function toObserverStatus(
  kind: "hosted-board" | "vercel-board",
  connection: VercelBoardConnectionStatus,
  label?: string,
): ObserverStatus {
  return {
    id: connection.id,
    kind,
    ...(label ? { label } : {}),
    enabled: true,
    state: mapBoardState(connection.state),
    ...(connection.lastGoodReadAt !== undefined ? { lastGoodAt: connection.lastGoodReadAt } : {}),
    ...(connection.detail ? { detail: connection.detail } : {}),
    ...(connection.fix ? { fix: connection.fix } : {}),
    metadata: {
      url: connection.url,
      transport: connection.transport,
      principal: connection.principal,
      channels: connection.channels,
      boardState: connection.state,
      subscribedThreads: connection.roomRouter?.subscribedThreads ?? 0,
    },
  };
}

function buildConnectRequest(spec: HostedBoardObserverSpec | VercelBoardObserverSpec): VercelBoardConnectRequest {
  return {
    id: spec.id,
    ...(spec.kind === "hosted-board"
      ? { url: spec.url, followMode: spec.followMode ?? "board" }
      : {
          ...(spec.url ? { url: spec.url } : { team: spec.team, ...(spec.board ? { board: spec.board } : {}) }),
          ...(spec.followMode ? { followMode: spec.followMode } : {}),
        }),
    credential: spec.credential,
    ...(spec.channels ? { channels: [...spec.channels] } : {}),
    ...(spec.mirror ? { mirror: [...spec.mirror] } : {}),
    ...(spec.probeChannel ? { probeChannel: spec.probeChannel } : {}),
    probe: spec.probe === true,
    ...(spec.roles ? { roles: [...spec.roles] } : {}),
    ...(spec.selfServe ? { selfServe: [...spec.selfServe] } : {}),
    ...(spec.syncChannels ? { syncChannels: [...spec.syncChannels] } : {}),
    ...(spec.ownerAllowlist ? { ownerAllowlist: [...spec.ownerAllowlist] } : {}),
  };
}

/**
 * Create an `ObserverAdapter` backed by `BrokerVercelBoardService` for either
 * `"hosted-board"` (Scout-hosted multi-tenant `@vercel/board`) or
 * `"vercel-board"` (BYO Vercel team board).
 *
 * Connections managed by this adapter are reconciled in-memory from declarative
 * config (`persist: false`) so they never pollute imperative `connections.json`.
 */
export function createBoardObserverAdapter<TSpec extends HostedBoardObserverSpec | VercelBoardObserverSpec>(
  kind: TSpec["kind"],
  service: Pick<BrokerVercelBoardService, "connect" | "disconnect" | "status">,
): ObserverAdapter<TSpec> {
  return {
    kind,
    async reconcile(spec: TSpec): Promise<ObserverStatus> {
      const result = await service.connect(buildConnectRequest(spec), { persist: false });
      return toObserverStatus(kind, result.status, spec.label);
    },
    async stop(id: string): Promise<void> {
      await service.disconnect(id);
    },
    async status(id: string): Promise<ObserverStatus | null> {
      try {
        const list = await service.status(id);
        const first = list[0];
        return first ? toObserverStatus(kind, first) : null;
      } catch {
        return null;
      }
    },
  };
}
