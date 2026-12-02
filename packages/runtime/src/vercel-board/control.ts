import type { VercelBoardTransport } from "./client.js";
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

export interface ScoutControlChannelsManifest {
  channels: Record<string, ScoutControlChannelRule>;
  updatedBy?: string;
  updatedAt?: string;
}

export interface ScoutControlHostCheckIn {
  host: string;
  nodeId?: string;
  state: "online" | "asleep" | "offline";
  appliedRevision: number;
  following: string[];
  agentCount?: number;
  seenAt: string;
}

export interface ScoutControlTeamDefaults {
  recommended: string[];
  roles?: Record<string, string>;
  updatedBy?: string;
  updatedAt?: string;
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

export interface ParsedControlState {
  manifests: Array<{
    messageId: string;
    principal: string;
    revision: number;
    editedAt: string | null;
    manifest: ScoutControlChannelsManifest;
  }>;
  hosts: Array<{
    messageId: string;
    principal: string;
    revision: number;
    card: ScoutControlHostCheckIn;
  }>;
  teamDefaults: {
    messageId: string;
    principal: string;
    revision: number;
    defaults: ScoutControlTeamDefaults;
  } | null;
}

/** Parse `scout/control` messages into structured manifests, host check-ins, and team defaults. */
export function parseControlMessages(messages: readonly VercelBoardWireMessage[]): ParsedControlState {
  const manifests: ParsedControlState["manifests"] = [];
  const hosts: ParsedControlState["hosts"] = [];
  let teamDefaults: ParsedControlState["teamDefaults"] = null;

  for (const message of messages) {
    if (message.deleted || message.from) continue;
    const principal = message.by?.principal ?? "unknown";
    const revision = message.revision ?? message.version ?? 1;
    const kind = message.labels?.kind;

    if (kind === "channels") {
      const manifest = extractControlBlock<ScoutControlChannelsManifest>(message, SCOUT_CONTROL_SCHEMA_NAMES.channels, 1);
      if (manifest && manifest.channels && typeof manifest.channels === "object") {
        manifests.push({ messageId: message.id, principal, revision, editedAt: message.editedAt ?? message.createdAt ?? null, manifest });
      }
      continue;
    }

    if (kind === "host") {
      const card = extractControlBlock<ScoutControlHostCheckIn>(message, SCOUT_CONTROL_SCHEMA_NAMES.host, 1);
      if (card && typeof card.host === "string") {
        hosts.push({ messageId: message.id, principal, revision, card });
      }
      continue;
    }

    if (kind === "team-defaults") {
      const defaults = extractControlBlock<ScoutControlTeamDefaults>(message, SCOUT_CONTROL_SCHEMA_NAMES.teamDefaults, 1);
      if (defaults && Array.isArray(defaults.recommended)) {
        teamDefaults = { messageId: message.id, principal, revision, defaults };
      }
    }
  }

  return { manifests, hosts, teamDefaults };
}

/** Register the 3 control schemas and ensure `scout/control` exists. Idempotent. */
export async function ensureScoutControlPlane(transport: VercelBoardTransport): Promise<void> {
  await transport.ensureChannel(SCOUT_CONTROL_CHANNEL);
  if (!transport.createSchema) return;
  for (const schema of SCOUT_CONTROL_SCHEMAS) {
    await transport.createSchema({
      name: schema.name,
      version: schema.version,
      description: schema.description,
      schema: schema.schema as unknown as Record<string, unknown>,
    });
  }
}

/** Return the sorted list of channel paths actively followed by a manifest. */
export function followedChannelsOf(manifest: ScoutControlChannelsManifest | null | undefined): string[] {
  if (!manifest?.channels) return [];
  return Object.entries(manifest.channels)
    .filter(([, rule]) => rule?.follow === true)
    .map(([channel]) => channel)
    .sort();
}
