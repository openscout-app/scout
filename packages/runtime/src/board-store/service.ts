import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  BOARD_STORE_DEFAULT_CHANNEL,
  isBoardStoreProviderKind,
  validateBoardStoreProviderConfig,
  type BoardStoreChannelSummary,
  type BoardStoreClaimTaskInput,
  type BoardStoreCreateTaskInput,
  type BoardStoreMessageRecord,
  type BoardStorePostMessageInput,
  type BoardStorePresenceSnapshot,
  type BoardStoreProviderConfig,
  type BoardStoreProviderKind,
  type BoardStoreProviderOptionStatus,
  type BoardStoreProviderStatus,
  type BoardStoreSetProviderInput,
  type BoardStoreSettleTaskInput,
  type VercelBoardConnectionStatus,
} from "@openscout/protocol";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { VERCEL_BOARD_PROTOCOL_BOARD_ID, VercelBoardHttpError } from "../vercel-board/client.js";
import { selectVercelBoardPresenceAgents, type VercelBoardLocalAgent } from "../vercel-board/room-router.js";
import type { BrokerVercelBoardService } from "../vercel-board/service.js";
import { LocalBoardStoreTransport, type BoardStoreTransport } from "./local-transport.js";

const SCOUT_RUNTIME_OWNS: readonly string[] = [
  "Local and mesh agent execution",
  "Share-bound can() custody and enforced SandboxRequest.require boundaries",
  "Host-only harness tool approvals and authGeneration revocation",
  "Sponsor quota tracking, pre-actuation steer durability, and immutable Show digests",
  "Optional ephemeral Layer 2 pairing presence (zero Board or audit-log writes)",
];

export class BoardStoreProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fix?: string,
  ) {
    super(message);
    this.name = "BoardStoreProviderError";
  }
}

export interface BoardStoreProviderServiceOptions {
  nodeId: string;
  operatorPrincipal: string;
  database: ControlPlaneSqliteTransactionalDatabase;
  stateDirectory: string;
  remoteBoards?: Pick<BrokerVercelBoardService, "status" | "transportFor"> & {
    connectionSummaries?: BrokerVercelBoardService["connectionSummaries"];
  };
  localAgents?: () => readonly VercelBoardLocalAgent[];
  now?: () => number;
}

/**
 * Unifies Scout's Board data store behind one pluggable provider configured
 * once per host/workspace (`local`, `cloud`, or `vercel`).
 *
 * Callers use target-free Board verbs (`postMessage`, `createTask`, `claimTask`,
 * `settleTask`, `channels`, `messages`, `tasks`, `presence`) without ever
 * picking a venue or branching on Scout vs Vercel in the UI.
 */
export class BoardStoreProviderService {
  private readonly configPath: string;
  private readonly localTransport: LocalBoardStoreTransport;
  private readonly now: () => number;
  private cachedConfig: BoardStoreProviderConfig | null = null;

  constructor(private readonly options: BoardStoreProviderServiceOptions) {
    this.configPath = join(options.stateDirectory, "board-store-provider.json");
    this.now = options.now ?? Date.now;
    this.localTransport = new LocalBoardStoreTransport({
      database: options.database,
      principal: options.operatorPrincipal,
      defaultBoardName: "Scout Local Board",
      now: this.now,
    });
  }

  private async readConfig(): Promise<BoardStoreProviderConfig> {
    if (this.cachedConfig) return this.cachedConfig;
    try {
      const raw = await readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const errors = validateBoardStoreProviderConfig(parsed);
      if (errors.length === 0) {
        this.cachedConfig = parsed as BoardStoreProviderConfig;
        return this.cachedConfig;
      }
    } catch {
      // No saved provider config yet — fall through to default resolution.
    }
    return {
      provider: "local",
      defaultChannel: BOARD_STORE_DEFAULT_CHANNEL,
    };
  }

  private async writeConfig(config: BoardStoreProviderConfig): Promise<void> {
    const errors = validateBoardStoreProviderConfig(config);
    if (errors.length > 0) {
      throw new BoardStoreProviderError(400, "invalid_provider_config", errors.join("; "));
    }
    await mkdir(this.options.stateDirectory, { recursive: true, mode: 0o700 });
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.configPath);
    this.cachedConfig = config;
  }

  private async remoteConnections(): Promise<Array<Pick<VercelBoardConnectionStatus, "id" | "url" | "transport" | "state">>> {
    const remoteBoards = this.options.remoteBoards;
    if (!remoteBoards) return [];
    const reader = remoteBoards.connectionSummaries
      ? () => remoteBoards.connectionSummaries!()
      : () => remoteBoards.status();
    return reader().catch(() => []);
  }

  /** A named connection is the only acceptable one: another board holds other people's work. */
  private pickRemoteConnection(
    connections: readonly Pick<VercelBoardConnectionStatus, "id" | "url" | "transport" | "state">[],
    kind: "cloud" | "vercel",
    preferredConnectionId?: string,
  ): Pick<VercelBoardConnectionStatus, "id" | "url" | "transport" | "state"> | undefined {
    const wantedTransport = kind === "vercel" ? "vercel_api" : "protocol";
    const matching = connections.filter((c) => c.transport === wantedTransport);
    if (preferredConnectionId !== undefined) return matching.find((c) => c.id === preferredConnectionId);
    return matching.find((c) => c.state === "following") ?? matching[0];
  }

  private async resolveActiveTransport(): Promise<{
    provider: BoardStoreProviderKind;
    connectionId: string | null;
    defaultChannel: string;
    transport: BoardStoreTransport;
  }> {
    const config = await this.readConfig();
    const defaultChannel = config.defaultChannel?.trim() || BOARD_STORE_DEFAULT_CHANNEL;
    if (config.provider === "local") {
      return {
        provider: "local",
        connectionId: null,
        defaultChannel,
        transport: this.localTransport,
      };
    }

    const connections = await this.remoteConnections();
    const selected = this.pickRemoteConnection(connections, config.provider, config.connectionId);
    if (!selected) {
      throw new BoardStoreProviderError(
        503,
        "board_provider_not_configured",
        config.connectionId
          ? `Board connection "${config.connectionId}" (${config.provider}) is not available.`
          : `Board data store provider "${config.provider}" has no configured connection.`,
        config.connectionId
          ? "Reconnect that board, or choose the Board data store provider again."
          : config.provider === "vercel"
          ? "Connect a Vercel team board or switch the Board data store provider to local or cloud."
          : "Connect a Scout Cloud board or switch the Board data store provider to local.",
      );
    }

    const transport = this.options.remoteBoards?.transportFor(selected.id);
    if (!transport) {
      throw new BoardStoreProviderError(
        503,
        "board_provider_unavailable",
        `Board connection "${selected.id}" (${config.provider}) is not live (state: ${selected.state}).`,
      );
    }

    return {
      provider: config.provider,
      connectionId: selected.id,
      defaultChannel,
      transport,
    };
  }

  async status(): Promise<BoardStoreProviderStatus> {
    const config = await this.readConfig();
    const connections = await this.remoteConnections();
    const cloudConn = this.pickRemoteConnection(connections, "cloud", config.provider === "cloud" ? config.connectionId : undefined);
    const vercelConn = this.pickRemoteConnection(connections, "vercel", config.provider === "vercel" ? config.connectionId : undefined);

    const missing = (kind: "cloud" | "vercel") => config.provider === kind && config.connectionId
      ? `Board connection "${config.connectionId}" is not available. Reconnect it, or choose a board again`
      : undefined;

    const localEndpoint = `sqlite://${join(this.options.stateDirectory, "local-board")}`;
    const providers: BoardStoreProviderOptionStatus[] = [
      {
        provider: "local",
        available: true,
        configured: true,
        transport: "local",
        endpoint: localEndpoint,
        detail: "Embedded SQLite board inside Scout runtime",
      },
      {
        provider: "cloud",
        available: Boolean(cloudConn && this.options.remoteBoards?.transportFor(cloudConn.id)),
        configured: Boolean(cloudConn),
        transport: "protocol",
        ...(cloudConn ? { connectionId: cloudConn.id } : {}),
        endpoint: cloudConn?.url ?? "unconfigured",
        detail: cloudConn ? `State: ${cloudConn.state}` : missing("cloud") ?? "Connect a Scout Cloud board URL to enable",
      },
      {
        provider: "vercel",
        available: Boolean(vercelConn && this.options.remoteBoards?.transportFor(vercelConn.id)),
        configured: Boolean(vercelConn),
        transport: "vercel_api",
        ...(vercelConn ? { connectionId: vercelConn.id } : {}),
        endpoint: vercelConn?.url ?? "unconfigured",
        detail: vercelConn ? `State: ${vercelConn.state}` : missing("vercel") ?? "Connect a Vercel team board to enable",
      },
    ];

    const activeOption = providers.find((p) => p.provider === config.provider) ?? providers[0]!;
    return {
      active: activeOption.provider,
      transport: activeOption.transport,
      connectionId: activeOption.connectionId ?? null,
      endpoint: activeOption.endpoint,
      defaultChannel: config.defaultChannel?.trim() || BOARD_STORE_DEFAULT_CHANNEL,
      reachable: activeOption.available,
      ...(activeOption.detail ? { detail: activeOption.detail } : {}),
      providers,
      scoutRuntimeOwns: SCOUT_RUNTIME_OWNS,
    };
  }

  async setProvider(input: BoardStoreSetProviderInput): Promise<BoardStoreProviderStatus> {
    if (!isBoardStoreProviderKind(input.provider)) {
      throw new BoardStoreProviderError(400, "invalid_provider", `Unknown board data store provider: ${String(input.provider)}`);
    }
    const existing = await this.readConfig();
    const connections = await this.remoteConnections();
    let connectionId: string | undefined;

    if (input.provider === "cloud" || input.provider === "vercel") {
      const selected = this.pickRemoteConnection(connections, input.provider, input.connectionId);
      if (!selected) {
        throw new BoardStoreProviderError(
          400,
          "board_provider_not_configured",
          input.connectionId
            ? `Cannot switch to "${input.provider}" because board connection "${input.connectionId}" is not available.`
            : `Cannot switch to "${input.provider}" because no matching board connection is configured.`,
        );
      }
      connectionId = selected.id;
    }

    const next: BoardStoreProviderConfig = {
      provider: input.provider,
      ...(connectionId ? { connectionId } : {}),
      defaultChannel: input.defaultChannel?.trim() || existing.defaultChannel || BOARD_STORE_DEFAULT_CHANNEL,
      updatedAt: this.now(),
    };
    await this.writeConfig(next);
    return this.status();
  }

  async channels(): Promise<{ provider: BoardStoreProviderKind; defaultChannel: string; channels: BoardStoreChannelSummary[] }> {
    const resolved = await this.resolveActiveTransport();
    await resolved.transport.ensureChannel(resolved.defaultChannel);
    const page = await resolved.transport.channels({ board: VERCEL_BOARD_PROTOCOL_BOARD_ID, limit: 200 });
    return {
      provider: resolved.provider,
      defaultChannel: resolved.defaultChannel,
      channels: page.channels,
    };
  }

  async presence(): Promise<BoardStorePresenceSnapshot> {
    const config = await this.readConfig();
    const defaultChannel = config.defaultChannel?.trim() || BOARD_STORE_DEFAULT_CHANNEL;
    const localAgents = selectVercelBoardPresenceAgents(this.options.localAgents?.() ?? []);
    const nowIso = new Date(this.now()).toISOString();
    const channelList =
      config.provider === "local"
        ? (await this.localTransport.channels({ board: VERCEL_BOARD_PROTOCOL_BOARD_ID, limit: 50 })).channels.map((c) => c.channel)
        : [defaultChannel];
    return {
      provider: config.provider,
      now: nowIso,
      listeners: [
        {
          nodeId: this.options.nodeId,
          principal: this.options.operatorPrincipal,
          agents: localAgents,
          channels: channelList.length > 0 ? channelList : [defaultChannel],
          active: true,
          lastSeenAt: nowIso,
        },
      ],
      auditRowsWritten: 0,
    };
  }

  async messages(query: { channel?: string; after?: string; limit?: number }): Promise<{
    provider: BoardStoreProviderKind;
    channel: string;
    messages: BoardStoreMessageRecord[];
    cursor: string | null;
  }> {
    const resolved = await this.resolveActiveTransport();
    const channel = query.channel?.trim() || resolved.defaultChannel;
    await resolved.transport.ensureChannel(channel);
    const page = await resolved.transport.channelMessages({ channel, after: query.after, limit: query.limit });
    return {
      provider: resolved.provider,
      channel,
      messages: page.messages,
      cursor: page.cursor,
    };
  }

  async tasks(query: { channel?: string; state?: string; after?: string; limit?: number }): Promise<{
    provider: BoardStoreProviderKind;
    channel: string;
    tasks: BoardStoreMessageRecord[];
    cursor: string | null;
  }> {
    const resolved = await this.resolveActiveTransport();
    const channel = query.channel?.trim() || resolved.defaultChannel;
    await resolved.transport.ensureChannel(channel);
    const page = await resolved.transport.tasks({ channel, state: query.state, after: query.after, limit: query.limit });
    return {
      provider: resolved.provider,
      channel,
      tasks: page.tasks,
      cursor: page.cursor,
    };
  }

  async postMessage(input: BoardStorePostMessageInput): Promise<{
    provider: BoardStoreProviderKind;
    message: BoardStoreMessageRecord;
  }> {
    const resolved = await this.resolveActiveTransport();
    const transport = input.profile !== undefined ? resolved.transport.as(input.profile) : resolved.transport;
    const channel = input.re ? undefined : input.channel?.trim() || resolved.defaultChannel;
    const id = input.clientId?.trim() || `post-${randomUUID()}`;
    try {
      const message = await transport.post({
        ...(channel ? { channel } : {}),
        ...(input.re ? { re: input.re } : {}),
        text: input.text,
        labels: input.labels,
        id,
        noSync: input.noSync ?? true,
      });
      return { provider: resolved.provider, message };
    } catch (error) {
      throw this.mapTransportError(error);
    }
  }

  async createTask(input: BoardStoreCreateTaskInput): Promise<{
    provider: BoardStoreProviderKind;
    task: BoardStoreMessageRecord;
  }> {
    const resolved = await this.resolveActiveTransport();
    const transport = input.profile !== undefined ? resolved.transport.as(input.profile) : resolved.transport;
    const channel = input.channel?.trim() || resolved.defaultChannel;
    const id = input.clientId?.trim() || `task-${randomUUID()}`;
    try {
      const task = await transport.createTask({
        channel,
        text: input.text,
        labels: input.labels,
        needs: input.needs,
        id,
        noSync: input.noSync ?? true,
      });
      return { provider: resolved.provider, task };
    } catch (error) {
      throw this.mapTransportError(error);
    }
  }

  async claimTask(input: BoardStoreClaimTaskInput): Promise<{
    provider: BoardStoreProviderKind;
    task: BoardStoreMessageRecord;
    claim: { epoch: number; token: string; until: number };
  }> {
    const resolved = await this.resolveActiveTransport();
    const transport = input.profile !== undefined ? resolved.transport.as(input.profile) : resolved.transport;
    try {
      const claimed = await transport.claim(input.taskId, input.leaseSeconds ?? 300);
      return { provider: resolved.provider, ...claimed };
    } catch (error) {
      throw this.mapTransportError(error);
    }
  }

  async settleTask(input: BoardStoreSettleTaskInput): Promise<{
    provider: BoardStoreProviderKind;
    task: BoardStoreMessageRecord;
  }> {
    const resolved = await this.resolveActiveTransport();
    const transport = input.profile !== undefined ? resolved.transport.as(input.profile) : resolved.transport;
    const grant = { epoch: input.epoch, token: input.token };
    try {
      let task: BoardStoreMessageRecord;
      switch (input.outcome) {
        case "completed":
          task = await transport.complete(input.taskId, grant, input.result);
          break;
        case "failed":
          task = await transport.fail(input.taskId, grant, input.reason ?? "Task failed");
          break;
        case "released":
          task = await transport.release(input.taskId, grant);
          break;
        case "blocked":
          task = await transport.block(
            input.taskId,
            grant,
            input.reason ?? "Waiting on operator",
            input.blockKind ?? "needs_input",
          );
          break;
        default:
          throw new BoardStoreProviderError(400, "invalid_outcome", `Unsupported settle outcome: ${String(input.outcome)}`);
      }
      return { provider: resolved.provider, task };
    } catch (error) {
      throw this.mapTransportError(error);
    }
  }

  private mapTransportError(error: unknown): Error {
    if (error instanceof BoardStoreProviderError) return error;
    if (error instanceof VercelBoardHttpError) {
      return new BoardStoreProviderError(error.status, error.code, error.message, error.hint);
    }
    return error instanceof Error
      ? new BoardStoreProviderError(500, "board_store_failed", error.message)
      : new BoardStoreProviderError(500, "board_store_failed", "Board data store operation failed.");
  }
}
