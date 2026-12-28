import { z } from "zod";

const connection = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  provider: z.literal("cursor"),
  tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
});
export type CloudConnection = z.infer<typeof connection>;

export function cloudSandboxConnections(env: NodeJS.ProcessEnv): CloudConnection[] {
  const raw = env.OPENSCOUT_CLOUD_SANDBOX_CONNECTIONS;
  if (raw === undefined) return [];
  try {
    const items = z.array(connection).parse(JSON.parse(raw));
    if (new Set(items.map(item => item.id)).size === items.length) return items;
  } catch { /* Neither parse errors nor config values may escape. */ }
  throw new CloudSandboxError("cloud_sandbox_config_invalid");
}

export class CloudSandboxError extends Error {
  constructor(
    readonly code: string,
    readonly uncertain = false,
    readonly agentId?: string,
    readonly status?: number,
    readonly retryAfterSeconds?: number,
  ) { super(code); }
}

export interface CloudPrompt { text: string; model?: string; mode?: "agent" | "plan" }
export interface CloudLaunch extends CloudPrompt {
  name?: string;
  repos?: { url: string; startingRef?: string }[];
  workOnCurrentBranch?: boolean;
  autoCreatePR?: boolean;
  idempotencyKey?: string;
}
export interface CloudAgent { id: string; status: string; name?: string; url?: string; latestRunId?: string }
export interface CloudRun { id: string; agentId: string; status: string; result?: string }
export interface PageOptions { limit?: number; cursor?: string; maxPages?: number }
interface Page<T> { items: T[]; truncated: boolean; nextCursor?: string }
export interface StreamOptions { signal?: AbortSignal; lastEventId?: string }
export type CloudEvent =
  | { source: "poll"; type: "snapshot"; run: CloudRun }
  | { source: "stream"; type: string; id?: string; data: Record<string, unknown> };

// A reply-only provider needs no inventory, launch or streaming support.
export interface CloudReply {
  followUp(agentId: string, prompt: CloudPrompt): Promise<{ id?: string; status: string }>;
}
export interface CloudSandbox extends CloudReply {
  launch(input: CloudLaunch): Promise<{ agent: CloudAgent; run: CloudRun }>;
  listAgents(options?: PageOptions & { includeArchived?: boolean }): Promise<Page<CloudAgent>>;
  getAgent(agentId: string): Promise<CloudAgent>;
  listRuns(agentId: string, options?: PageOptions): Promise<Page<CloudRun>>;
  getRun(agentId: string, runId: string): Promise<CloudRun>;
  streamRun(agentId: string, runId: string, options?: StreamOptions): AsyncIterable<CloudEvent>;
  followUp(agentId: string, prompt: CloudPrompt): Promise<CloudRun>;
  cancel(agentId: string, runId: string): Promise<{ id: string }>;
}
