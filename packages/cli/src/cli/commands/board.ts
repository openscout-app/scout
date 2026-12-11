import { scoutBrokerPaths, type VercelBoardConnectionStatus, type VercelBoardMessagesResponse } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import { resolveBrokerControlUrl } from "@openscout/runtime/local-config";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { isLoopbackBoardUrl, runVercelBoardCommand } from "./vercel-board.ts";

export const BOARD_SUBCOMMANDS = new Set([
  "connect",
  "status",
  "follow",
  "claim",
  "promote",
  "plan",
  "lead",
  "role",
  "messages",
  "handoffs",
  "dispatcher",
]);

export const BOARD_HELP = [
  "scout board [<id>] [--channel <channel>] [--all] [--limit <n>] [--json]",
  "scout board connect --local [--url http://127.0.0.1:4100/api/board] [--id local]",
  "scout board connect --team <team> [--board scout|General] --credential secret_cli:<entry>",
  "scout board status|follow|claim|promote|plan|lead|role|messages|handoffs|dispatcher ...",
  "",
  "Show a live snapshot of your most recently engaged connected board (active leases,",
  "#work tasks, recent #general activity, and a footer listing other connected boards).",
  "",
  "Read or post in a board channel with the room commands (rooms_read and rooms_say over MCP):",
  "  scout room read board:<id>:<channel>",
  "  scout room say board:<id>:<channel> \"<message>\"",
  "",
  "Board selection when <id> is omitted:",
  "  1. Any board with active held claims (newest lease renewal first)",
  "  2. Most recent channel activity (newest lastDeltaAt across mirrored channels)",
  "  3. Most recent successful read (lastGoodReadAt)",
  "  4. Local machine board (127.0.0.1 / local), then general",
  "",
  "Plan & dispatch parameters (non-dogmatic — the lead chooses the shape):",
  "  scout board plan ... --mode freeform|independent|dag|sequential --assurance at-most-once|only-once|at-least-once",
  "  scout board dispatcher ... --channel work --assurance at-most-once|only-once|at-least-once",
  "",
  "Options:",
  "  <id>                Board connection ID (defaults to most recently engaged)",
  "  --channel <name>    Inspect a single channel instead of the default overview",
  "  --all               List every connected board ranked by recent activity",
  "  --limit <n>         Max messages per channel to fetch (default: 15)",
  "  --json              Output structured JSON",
].join("\n");

export function localBoardInspectorUrl(boardUrl: string): string | null {
  if (!isLoopbackBoardUrl(boardUrl)) return null;
  try {
    const parsed = new URL(boardUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function boardActivityTimestamp(connection: VercelBoardConnectionStatus): number {
  let latest = 0;
  for (const claim of connection.claims ?? []) {
    if (typeof claim.renewedAt === "number" && claim.renewedAt > latest) latest = claim.renewedAt;
  }
  for (const entry of connection.mirror ?? []) {
    if (typeof entry.lastDeltaAt === "number" && entry.lastDeltaAt > latest) latest = entry.lastDeltaAt;
  }
  return latest;
}

export function rankConnectedBoards(connections: readonly VercelBoardConnectionStatus[]): VercelBoardConnectionStatus[] {
  return [...connections].sort((a, b) => {
    const heldDiff = (b.custody?.held ?? 0) - (a.custody?.held ?? 0);
    if (heldDiff !== 0) return heldDiff;

    const activityDiff = boardActivityTimestamp(b) - boardActivityTimestamp(a);
    if (activityDiff !== 0) return activityDiff;

    const readDiff = (b.lastGoodReadAt ?? 0) - (a.lastGoodReadAt ?? 0);
    if (readDiff !== 0) return readDiff;

    const aLocal = a.id === "local" || isLoopbackBoardUrl(a.url) ? 1 : 0;
    const bLocal = b.id === "local" || isLoopbackBoardUrl(b.url) ? 1 : 0;
    if (bLocal !== aLocal) return bLocal - aLocal;

    const aGeneral = a.id === "general" ? 1 : 0;
    const bGeneral = b.id === "general" ? 1 : 0;
    if (bGeneral !== aGeneral) return bGeneral - aGeneral;

    return a.id.localeCompare(b.id);
  });
}

export function pickMostRecentlyEngagedBoard(
  connections: readonly VercelBoardConnectionStatus[],
  requestedId?: string,
): VercelBoardConnectionStatus | null {
  if (!connections.length) return null;
  if (requestedId) {
    const exact = connections.find(connection => connection.id === requestedId);
    if (!exact) {
      throw new ScoutCliError(
        `No connected board named "${requestedId}". Connected: ${connections.map(c => c.id).join(", ")}.`,
      );
    }
    return exact;
  }
  return rankConnectedBoards(connections)[0] ?? null;
}

function boardScopeLabel(connection: VercelBoardConnectionStatus): string {
  return isLoopbackBoardUrl(connection.url) ? `This machine · ${connection.id}` : `Fleet · ${connection.id}`;
}

function summarizeOneLine(text: string, maxChars = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function pickOverviewChannels(connection: VercelBoardConnectionStatus, requestedChannel?: string): string[] {
  const followed = (connection.mirror ?? []).map(entry => entry.channel);
  if (requestedChannel) return [requestedChannel];
  const ordered: string[] = [];
  for (const preferred of ["work", "general"]) {
    if (followed.includes(preferred)) ordered.push(preferred);
  }
  for (const ch of followed) {
    if (ordered.length >= 2) break;
    if (!ordered.includes(ch) && !ch.startsWith("scout/")) ordered.push(ch);
  }
  return ordered.length ? ordered : followed.slice(0, 2);
}

export interface BoardSnapshotPayload {
  selected: VercelBoardConnectionStatus;
  channels: VercelBoardMessagesResponse[];
  others: VercelBoardConnectionStatus[];
  inspectorUrl: string | null;
}

export function formatBoardSnapshot(snapshot: BoardSnapshotPayload): string {
  const { selected, channels, others, inspectorUrl } = snapshot;
  const lines: string[] = [];
  const verifiedSuffix = selected.verified ? "" : " (not verified)";
  lines.push(`${boardScopeLabel(selected)} [${selected.state}${verifiedSuffix}]`);
  lines.push(`  Board: ${selected.url}${inspectorUrl ? `  ·  Inspector: ${inspectorUrl}` : ""}`);

  if (selected.claims?.length) {
    lines.push("  Active leases:");
    for (const claim of selected.claims) {
      const left = claim.until === null ? "" : ` (${Math.max(0, Math.round((claim.until - Date.now()) / 1000))}s left)`;
      lines.push(`    #${claim.taskId}  ${claim.agentId} (${claim.profile}, epoch ${claim.epoch ?? "?"})${left}`);
    }
  }

  for (const channelView of channels) {
    lines.push("");
    const roots = channelView.messages.filter(message => !message.re && !message.deleted);
    const tasks = roots.filter(message => Boolean(message.task));
    const posts = roots.filter(message => !message.task);

    if (tasks.length) {
      const counts = new Map<string, number>();
      for (const task of tasks) {
        const state = task.task!.state;
        counts.set(state, (counts.get(state) ?? 0) + 1);
      }
      const summary = [...counts.entries()].map(([state, count]) => `${count} ${state}`).join(", ");
      lines.push(`#${channelView.channel} (${summary})`);
      for (const message of tasks.slice(-10)) {
        const state = message.task!.state;
        const agent = message.labels?.["scout.agent"];
        const mode = message.labels?.["scout.mode"];
        const assurance = message.labels?.["scout.assurance"];
        const title = summarizeOneLine(message.text.split("\n")[0] ?? message.text, 90);
        const meta = [agent, mode, assurance].filter(Boolean).join(" · ");
        lines.push(`  #${message.id} [${state}]${meta ? ` (${meta})` : ""} ${title}`);
        const detail = message.task!.result ?? message.task!.reason;
        if (detail) lines.push(`      ${summarizeOneLine(detail, 140)}`);
      }
    }

    if (posts.length) {
      if (!tasks.length) lines.push(`#${channelView.channel} (${posts.length} recent)`);
      else lines.push(`  Recent messages in #${channelView.channel}:`);
      for (const message of posts.slice(-5)) {
        const who = message.by ? `${message.by.profile ?? message.by.principal}` : "unknown";
        lines.push(`  #${message.id} [${who}] ${summarizeOneLine(message.text, 130)}`);
      }
    }

    if (!tasks.length && !posts.length) {
      lines.push(`#${channelView.channel} (empty)`);
    }
  }

  if (others.length) {
    const otherLabels = others.map(connection => {
      const scope = isLoopbackBoardUrl(connection.url) ? "local" : "fleet";
      const totalMsgs = (connection.mirror ?? []).reduce((sum, entry) => sum + (entry.messages ?? 0), 0);
      const held = connection.custody?.held ?? 0;
      const tags = [scope, held > 0 ? `${held} active` : null, totalMsgs > 0 ? `${totalMsgs} msgs` : null].filter(Boolean).join(", ");
      return `${connection.id} (${tags})`;
    });
    lines.push("");
    lines.push(`Other boards: ${otherLabels.join(" · ")}`);
    lines.push("Jump: scout board <id>  |  All: scout board --all");
  }

  return lines.join("\n");
}

export function formatAllBoardsSummary(connections: readonly VercelBoardConnectionStatus[]): string {
  if (!connections.length) {
    return "No connected boards. Start a local board (`bunx @vercel/board serve --port 4100 --dir ~/.board --no-open`) and run `scout board connect --local`.";
  }
  const ranked = rankConnectedBoards(connections);
  return ranked.map((connection, index) => {
    const marker = index === 0 ? "*" : " ";
    const channels = (connection.mirror ?? []).map(entry => `#${entry.channel}`).join(", ") || "none";
    const activity = boardActivityTimestamp(connection);
    const activityLabel = activity ? `last activity ${new Date(activity).toISOString()}` : "no recent activity";
    const held = connection.custody?.held ? `, ${connection.custody.held} held` : "";
    return `${marker} ${boardScopeLabel(connection)} [${connection.state}${held}]  ${channels}  (${activityLabel})`;
  }).join("\n");
}

export async function runBoardCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.length && BOARD_SUBCOMMANDS.has(args[0]!)) {
    await runVercelBoardCommand(context, args);
    return;
  }
  if (args.some(arg => arg === "--help" || arg === "-h" || arg === "help")) {
    context.output.writeText(BOARD_HELP);
    return;
  }

  let requestedId: string | undefined;
  let requestedChannel: string | undefined;
  let showAll = false;
  let limit = 15;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--all") { showAll = true; continue; }
    if (arg === "--channel") {
      const value = args[++i];
      if (!value?.trim() || value.startsWith("--")) throw new ScoutCliError("--channel requires a channel name.");
      requestedChannel = value.replace(/^#/, "").trim();
      continue;
    }
    if (arg === "--limit") {
      const value = args[++i];
      if (!value || !/^\d+$/.test(value)) throw new ScoutCliError("--limit requires a whole number.");
      limit = Math.max(1, Math.min(100, Number(value)));
      continue;
    }
    if (arg.startsWith("-")) {
      throw new ScoutCliError(`Unknown option ${arg}. See scout board --help.`);
    }
    if (!requestedId) {
      requestedId = arg.trim();
      continue;
    }
    if (!requestedChannel) {
      requestedChannel = arg.replace(/^#/, "").trim();
      continue;
    }
    throw new ScoutCliError(`Unexpected argument ${arg}. See scout board --help.`);
  }

  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || resolveBrokerSocketPathForBaseUrl(baseUrl);
  const fetchJson = async <T>(path: string): Promise<T> => {
    try {
      return await requestScoutBrokerJson<T>(baseUrl, path, {
        method: "GET",
        socketPath,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (!(error instanceof ScoutBrokerHttpError)) {
        throw new ScoutCliError(`Could not reach the Scout broker at ${baseUrl}${socketPath ? ` or ${socketPath}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let payload: Record<string, any> = {};
      try { payload = JSON.parse(error.body) ?? {}; } catch {}
      throw new ScoutCliError([payload.message ?? payload.error ?? `Broker returned HTTP ${error.status}`, ...(payload.fix ? [`Fix: ${payload.fix}`] : [])].join("\n"));
    }
  };

  const statusPayload = await fetchJson<{ connections?: VercelBoardConnectionStatus[] }>(scoutBrokerPaths.v1.vercelBoardStatus);
  const connections = statusPayload.connections ?? [];

  if (showAll) {
    const ranked = rankConnectedBoards(connections);
    context.output.writeValue({ connections: ranked }, () => formatAllBoardsSummary(ranked));
    return;
  }

  const selected = pickMostRecentlyEngagedBoard(connections, requestedId);
  if (!selected) {
    context.output.writeValue({ selected: null, connections: [] }, () => formatAllBoardsSummary([]));
    return;
  }

  const targetChannels = pickOverviewChannels(selected, requestedChannel);
  const channelViews: VercelBoardMessagesResponse[] = [];
  for (const channel of targetChannels) {
    const query = new URLSearchParams({ connection: selected.id, channel, limit: String(limit) });
    try {
      const view = await fetchJson<VercelBoardMessagesResponse>(`${scoutBrokerPaths.v1.vercelBoardMessages}?${query}`);
      channelViews.push(view);
    } catch (error) {
      if (requestedChannel) throw error;
    }
  }

  const others = rankConnectedBoards(connections).filter(connection => connection.id !== selected.id);
  const snapshot: BoardSnapshotPayload = {
    selected,
    channels: channelViews,
    others,
    inspectorUrl: localBoardInspectorUrl(selected.url),
  };
  context.output.writeValue(snapshot, () => formatBoardSnapshot(snapshot));
}
