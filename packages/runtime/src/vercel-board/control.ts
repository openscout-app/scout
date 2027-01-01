import { isVercelBoardChannelPath, type VercelBoardConnectionConfig } from "@openscout/protocol";
import type { VercelBoardTransport } from "./client.js";
import { vercelBoardScopedId } from "./projection.js";
import type { VercelBoardWireMessage } from "./wire.js";

/**
 * Board-native fleet control plane (`scout/control`).
 *
 * Uses native `@vercel/board` schemas, structured JSON blocks, labels, and
 * optimistic revision CAS (`POST /messages/:id/edit`) so every Scout host
 * converges on the signed-in user's channel manifest without mesh RPC.
 */

export const SCOUT_CONTROL_CHANNEL = "scout/control";

export const SCOUT_CONTROL_SCHEMA_NAMES = Object.freeze({
  channels: "scout-channels",
  host: "scout-host",
  teamDefaults: "scout-team-defaults",
} as const);

export interface ScoutControlChannelRule {
  follow: boolean;
  role?: string;
  delivery?: "mention" | "direct-reply" | "broadcast" | "muted";
  muted?: boolean;
}

interface ScoutControlChannelsManifest {
  channels: Record<string, ScoutControlChannelRule>;
  updatedBy?: string;
  updatedAt?: string;
}

interface ScoutControlHostCheckIn {
  host: string;
  nodeId?: string;
  state: "online" | "asleep" | "offline";
  appliedRevision: number;
  following: string[];
  agentCount?: number;
  seenAt: string;
}

export const SCOUT_CONTROL_SCHEMAS = Object.freeze([
  {
    name: SCOUT_CONTROL_SCHEMA_NAMES.channels,
    version: 1,
    description: "Per-user Scout channel follow and delivery manifest",
    schema: {
      type: "object",
      required: ["channels"],
      additionalProperties: false,
      properties: {
        channels: {
          type: "object",
          additionalProperties: {
            type: "object",
            required: ["follow"],
            additionalProperties: false,
            properties: {
              follow: { type: "boolean" },
              role: { type: "string", minLength: 1, maxLength: 64 },
              delivery: { type: "string", enum: ["mention", "direct-reply", "broadcast", "muted"] },
              muted: { type: "boolean" },
            },
          },
        },
        updatedBy: { type: "string", maxLength: 128 },
        updatedAt: { type: "string", maxLength: 64 },
      },
    },
  },
  {
    name: SCOUT_CONTROL_SCHEMA_NAMES.host,
    version: 1,
    description: "Per-host Scout convergence and presence card",
    schema: {
      type: "object",
      required: ["host", "state", "appliedRevision", "following", "seenAt"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1, maxLength: 128 },
        nodeId: { type: "string", minLength: 1, maxLength: 128 },
        state: { type: "string", enum: ["online", "asleep", "offline"] },
        appliedRevision: { type: "integer", minimum: 0 },
        following: { type: "array", items: { type: "string", maxLength: 256 }, maxItems: 200 },
        agentCount: { type: "integer", minimum: 0 },
        seenAt: { type: "string", maxLength: 64 },
      },
    },
  },
  {
    name: SCOUT_CONTROL_SCHEMA_NAMES.teamDefaults,
    version: 1,
    description: "Shared recommended channel defaults for a Board",
    schema: {
      type: "object",
      required: ["recommended"],
      additionalProperties: false,
      properties: {
        recommended: { type: "array", items: { type: "string", maxLength: 256 }, maxItems: 200 },
        roles: { type: "object", additionalProperties: { type: "string", maxLength: 64 } },
        updatedBy: { type: "string", maxLength: 128 },
        updatedAt: { type: "string", maxLength: 64 },
      },
    },
  },
] as const);

export function formatControlBlock(summary: string, schemaName: string, version: number, data: unknown): string {
  return `${summary}\n\n\`\`\`json#${schemaName}@${version}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function extractControlBlock<T>(message: VercelBoardWireMessage, schemaName: string, version = 1): T | null {
  const fromBlocks = message.blocks?.find((block) => block.schema === schemaName && block.version === version);
  if (fromBlocks && fromBlocks.data && typeof fromBlocks.data === "object") {
    return fromBlocks.data as T;
  }
  const fence = new RegExp("```json#" + schemaName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "@" + String(version) + "\\s*\\n([\\s\\S]*?)\\n```");
  const match = fence.exec(message.text);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === "object" ? parsed as T : null;
  } catch {
    return null;
  }
}

const blocked: ScoutControlChannelRule = { follow: false };
const heartbeat = 60_000;
const CONTROL_PAGE_LIMIT = 500;
const MAX_CONTROL_PAGES = 5;
const DELTA_REFRESH_COOLDOWN_MS = 2_000;

function readRules(message?: VercelBoardWireMessage): Map<string, ScoutControlChannelRule> {
  if (!message) return new Map();
  const data = extractControlBlock<ScoutControlChannelsManifest>(message, "scout-channels");
  if (!data?.channels || Array.isArray(data.channels) || typeof data.channels !== "object") throw new Error("Invalid channel manifest");
  const rules = new Map<string, ScoutControlChannelRule>();
  for (const [path, rule] of Object.entries(data.channels)) {
    if (!isVercelBoardChannelPath(path) || typeof rule?.follow !== "boolean"
      || (rule.delivery !== undefined && !["mention", "direct-reply", "broadcast", "muted"].includes(rule.delivery))
      || (rule.role !== undefined && (typeof rule.role !== "string" || !rule.role.trim() || rule.role.length > 64))
      || (rule.muted !== undefined && typeof rule.muted !== "boolean")) throw new Error("Invalid channel preference");
    rules.set(path, rule.role !== undefined ? { ...rule, role: rule.role.trim() } : rule);
  }
  return rules;
}

function unique(messages: VercelBoardWireMessage[]) {
  if (messages.length > 1) throw new Error("Ambiguous board control records");
  return messages[0];
}

/** An overlay on local permissions. Never update credentials, dispatch policy or role declarations. */
export class BoardPreferences {
  private rules?: Map<string, ScoutControlChannelRule>;
  private readonly revisions = new Map<string, number>();
  private pending?: Promise<void>;
  private lastReadAt?: number;
  private lastCheckIn?: number;
  private retryAfter = 0;
  private generation = 0;

  constructor(
    private readonly config: VercelBoardConnectionConfig,
    private readonly transport: VercelBoardTransport,
    private readonly nodeId: string,
    private readonly now: () => number,
    private readonly warn?: (message: string, error?: unknown) => void,
  ) {}

  get enabled() { return this.config.channels.includes(SCOUT_CONTROL_CHANNEL); }

  rule(channel: string): ScoutControlChannelRule | undefined {
    if (channel === SCOUT_CONTROL_CHANNEL) return blocked;
    if (!this.enabled) return undefined;
    if (!this.rules || !(this.config.mirror ?? this.config.channels).includes(channel)) return blocked;
    return this.rules.get(channel);
  }

  reset() {
    this.generation++;
    this.pending = undefined;
    this.rules = undefined;
    this.lastReadAt = undefined;
    this.lastCheckIn = undefined;
    this.retryAfter = 0;
    this.revisions.clear();
  }

  async refresh(options?: { force?: boolean; minIntervalMs?: number }) {
    if (!this.enabled) return;
    const minIntervalMs = options?.force ? 0 : (options?.minIntervalMs ?? 0);
    const fresh = () => minIntervalMs > 0 && this.rules !== undefined
      && this.lastReadAt !== undefined && this.now() - this.lastReadAt < minIntervalMs;
    if (fresh()) return;
    if (this.pending) {
      // A live delta can arrive after an in-flight poll took its snapshot.
      const generation = this.generation;
      await this.pending;
      if (generation !== this.generation || !this.enabled || fresh()) return;
      if (this.pending) return this.pending;
    }
    const generation = this.generation;
    this.pending = this.read(generation).catch(error => {
      if (generation !== this.generation) return;
      this.rules = undefined;
      this.lastReadAt = undefined;
      this.warn?.("[vercel-board] Automatic delivery paused: could not resolve scout/control", error);
    }).finally(() => { if (generation === this.generation) this.pending = undefined; });
    return this.pending;
  }

  async refreshForDelta(controlChanged: boolean) {
    return this.refresh(controlChanged ? { force: true } : { minIntervalMs: DELTA_REFRESH_COOLDOWN_MS });
  }

  private async read(generation: number) {
    const messages: VercelBoardWireMessage[] = [];
    let after = "0";
    let truncated = false;
    for (let pageIndex = 0; pageIndex < MAX_CONTROL_PAGES; pageIndex++) {
      const page = await this.transport.channelMessages({
        channel: SCOUT_CONTROL_CHANNEL,
        after,
        limit: CONTROL_PAGE_LIMIT,
      });
      if (generation !== this.generation) return;
      messages.push(...page.messages);
      if (page.messages.length < CONTROL_PAGE_LIMIT) {
        break;
      }
      if (!page.cursor || page.cursor === after || pageIndex === MAX_CONTROL_PAGES - 1) {
        truncated = true;
        break;
      }
      after = page.cursor;
    }
    if (truncated) throw new Error("Incomplete scout/control history");
    const own = messages.filter(m => m.channel === SCOUT_CONTROL_CHANNEL && !m.deleted && !m.from && !m.re && !m.task
      && m.by?.principal === this.config.principal);
    const hosts = own.filter(m => m.labels.kind === "host" && (!m.by?.profile || m.by.profile === this.config.profile));
    const host = unique(hosts.filter(m => {
      const card = extractControlBlock<ScoutControlHostCheckIn>(m, "scout-host", 2) ?? extractControlBlock<ScoutControlHostCheckIn>(m, "scout-host");
      return card?.nodeId === this.nodeId;
    }));
    // Only the principal writes preferences. A local agent's profile shares
    // that principal but must never be able to enable broadcast.
    const operator = own.filter(m => !m.by?.profile && m.by?.actor === this.config.principal);
    const shared = unique(operator.filter(m => m.labels.kind === "channels"));
    const machine = host && unique(operator.filter(m => m.labels.kind === "machine-channels" && m.labels.hostcard === host.id));
    const rules = readRules(shared);
    for (const [path, rule] of readRules(machine)) rules.set(path, rule);
    for (const record of [shared, machine]) {
      if (!record) continue;
      const revision = record.revision ?? record.version;
      if (revision < (this.revisions.get(record.id) ?? 0)) throw new Error("Stale board preferences");
      this.revisions.set(record.id, revision);
    }
    this.rules = rules;
    this.lastReadAt = this.now();
    // A read-only connection reads its preferences and writes no host check-in.
    if (this.config.readOnly === true) return;
    // Existing host cards from other clients (especially v2) own their payload.
    // Never overwrite their specs or impersonate a different profile.
    if (this.now() < this.retryAfter) return;
    const hostId = vercelBoardScopedId("scout-host", this.config.principal, this.nodeId);
    if (host && (host.labels.publisher !== "scout-runtime" || host.by?.profile !== this.config.profile
      || !extractControlBlock(host, "scout-host"))) return;
    const following = (this.config.mirror ?? this.config.channels).filter(path => this.rule(path)?.follow !== false);
    const appliedRevision = shared?.revision ?? shared?.version ?? 0;
    const previous = host && extractControlBlock<ScoutControlHostCheckIn>(host, "scout-host");
    if (previous && previous.appliedRevision === appliedRevision && JSON.stringify(previous.following) === JSON.stringify(following)
      && this.lastCheckIn !== undefined && this.now() - this.lastCheckIn < heartbeat) return;
    const card: ScoutControlHostCheckIn = {
      host: this.nodeId, nodeId: this.nodeId, state: "online", following, appliedRevision, seenAt: new Date(this.now()).toISOString(),
    };
    const text = formatControlBlock("Scout host check-in", "scout-host", 1, card);
    try {
      if (host) {
        await this.transport.edit?.(host.id, text, { revision: host.revision ?? host.version });
      } else {
        await this.transport.post({ channel: SCOUT_CONTROL_CHANNEL, id: hostId,
          text, labels: { kind: "host", publisher: "scout-runtime" }, noSync: true });
      }
      if (generation === this.generation) this.lastCheckIn = this.now();
    } catch (error) {
      if (generation !== this.generation) return;
      this.retryAfter = this.now() + heartbeat;
      this.warn?.("[vercel-board] Could not update host check-in. Verify scout-host@1 is registered.", error);
    }
  }
}
