import { isVercelBoardChannelPath, type VercelBoardConnectionConfig } from "@openscout/protocol";
import type { VercelBoardTransport } from "./client.js";
import { extractControlBlock, formatControlBlock, SCOUT_CONTROL_CHANNEL, type ScoutControlChannelRule, type ScoutControlChannelsManifest, type ScoutControlHostCheckIn } from "./control.js";
import { vercelBoardScopedId } from "./projection.js";
import type { VercelBoardWireMessage } from "./wire.js";

const blocked: ScoutControlChannelRule = { follow: false };
const heartbeat = 60_000;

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
    rules.set(path, rule);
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
    this.lastCheckIn = undefined;
    this.retryAfter = 0;
    this.revisions.clear();
  }

  async refresh() {
    if (!this.enabled) return;
    if (this.pending) {
      // A live delta can arrive after an in-flight poll took its snapshot.
      const generation = this.generation;
      await this.pending;
      if (generation !== this.generation || !this.enabled) return;
      if (this.pending) return this.pending;
    }
    const generation = this.generation;
    this.pending = this.read(generation).catch(error => {
      if (generation !== this.generation) return;
      this.rules = undefined;
      this.warn?.("[vercel-board] Automatic delivery paused: could not resolve scout/control", error);
    }).finally(() => { if (generation === this.generation) this.pending = undefined; });
    return this.pending;
  }

  private async read(generation: number) {
    const { messages } = await this.transport.channelMessages({ channel: SCOUT_CONTROL_CHANNEL, limit: 100 });
    if (generation !== this.generation) return;
    // Vercel returns the latest 100. A missing record in a full page may be an
    // older mute, so never fall back to a wider delivery scope in that case.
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
    if (messages.length >= 100) throw new Error("Incomplete scout/control history");
    const rules = readRules(shared);
    for (const [path, rule] of readRules(machine)) rules.set(path, rule);
    for (const record of [shared, machine]) {
      if (!record) continue;
      const revision = record.revision ?? record.version;
      if (revision < (this.revisions.get(record.id) ?? 0)) throw new Error("Stale board preferences");
      this.revisions.set(record.id, revision);
    }
    this.rules = rules;
    // Existing host cards from other clients (especially v2) own their payload.
    // Never overwrite their specs or impersonate a different profile.
    if (this.now() < this.retryAfter) return;
    const hostId = vercelBoardScopedId("scout-host", this.config.principal, this.nodeId);
    if (host && (host.id !== hostId || host.labels.publisher !== "scout-runtime" || host.by?.profile !== this.config.profile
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
