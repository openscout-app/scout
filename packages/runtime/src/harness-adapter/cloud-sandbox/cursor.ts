import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  CloudSandboxError, type CloudConnection, type CloudLaunch, type CloudPrompt,
  type CloudSandbox, type PageOptions, type StreamOptions,
} from "./index.js";
import { checkEventId, frames } from "./stream.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const agentId = z.string().regex(new RegExp("^bc-" + uuid + "$", "i"));
const runId = z.string().regex(new RegExp("^run-" + uuid + "$", "i"));
const timestamps = { createdAt: z.string(), updatedAt: z.string() };
const agent = z.object({
  id: agentId, status: z.string().min(1), ...timestamps,
  env: z.object({ type: z.string(), name: z.string().optional() }),
  url: z.string(), name: z.string().optional(), latestRunId: runId.optional(),
  repos: z.array(z.object({ url: z.string(), startingRef: z.string().optional(), prUrl: z.string().optional() })).optional(),
});
const run = z.object({
  id: runId, agentId, status: z.string().min(1), ...timestamps,
  result: z.string().optional(), durationMs: z.number().optional(),
  git: z.object({ branches: z.array(z.object({
    repoUrl: z.string(), branch: z.string().optional(), prUrl: z.string().optional(),
  })) }).optional(),
});
const runFor = (id: string) => run.refine(item => item.agentId === id);

function path(id: string) {
  if (!agentId.safeParse(id).success) throw new CloudSandboxError("invalid_cursor_agent_id");
  return "/" + id;
}

function runPath(id: string, rid: string) {
  if (!runId.safeParse(rid).success) throw new CloudSandboxError("invalid_cursor_run_id");
  return path(id) + "/runs/" + rid;
}

function prompt({ text, model, mode }: CloudPrompt) {
  if (!text?.trim() || (mode !== undefined && mode !== "plan" && mode !== "agent")) {
    throw new CloudSandboxError("invalid_cursor_prompt");
  }
  return { prompt: { text }, model: model === undefined ? undefined : { id: model }, mode };
}

const MAX_IDEMPOTENT_LAUNCHES = 256;

function checkIdempotencyKey(key: string) {
  if (!/^[!-~]{1,256}$/.test(key)) throw new CloudSandboxError("invalid_idempotency_key");
}

function deterministicAgentId(connectionId: string, key: string) {
  const bytes = Uint8Array.from(
    createHash("sha256").update(`cursor:launch:${connectionId}:${key}`).digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `bc-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function launchFingerprint(input: CloudLaunch) {
  return JSON.stringify({
    text: input.text,
    model: input.model ?? null,
    mode: input.mode ?? null,
    name: input.name ?? null,
    repos: input.repos ?? null,
    workOnCurrentBranch: input.workOnCurrentBranch ?? null,
    autoCreatePR: input.autoCreatePR ?? null,
  });
}

async function readJson(response: Response, limit = 4 * 1024 * 1024) {
  if (!response.body) throw new Error("Missing JSON response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode());
      limit -= chunk.value.length;
      if (limit < 0) throw new Error();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => {}); }
}

async function rejection(response: Response, mutation: boolean, id?: string) {
  const { status } = response;
  let code = "cursor_http_" + status;
  if (status === 409) {
    try {
      const reason = (await readJson(response, 16384))?.error?.code;
      if (["agent_busy", "agent_archived", "agent_id_conflict", "run_not_cancellable"].includes(reason)) code = reason;
    } catch { /* HTTP rejection is definitive even without a readable reason. */ }
  } else {
    void response.body?.cancel().catch(() => {});
  }
  const retry = response.headers.get("retry-after");
  const seconds = status === 429 && retry && /^\d+$/.test(retry) && Number.isSafeInteger(Number(retry)) ? Number(retry) : undefined;
  return new CloudSandboxError(code, mutation && status >= 500, id, status, seconds);
}

// Contract-tested foundation only. Not live-verified against Cursor Cloud Agents v1.
export function cursorCloudSandbox(
  connection: CloudConnection,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  async function request(
    suffix: string, signal: AbortSignal, id?: string, body?: object, headers: Record<string, string> = {},
  ) {
    const token = env[connection.tokenEnv]?.trim();
    if (!token) throw new CloudSandboxError("cloud_sandbox_credential_missing");
    const post = body !== undefined;
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await fetcher("https://api.cursor.com/v1/agents" + suffix, {
        method: post ? "POST" : "GET", redirect: "error", signal,
        headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    } catch { throw new CloudSandboxError("cursor_transport_unconfirmed", post, id); }
    if (!response.ok) throw await rejection(response, post, id);
    return response;
  }

  async function json<T>(
    suffix: string,
    schema: z.ZodType<T>,
    id?: string,
    body?: object,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ) {
    const timeout = AbortSignal.timeout(30_000);
    const response = await request(suffix, signal ? AbortSignal.any([signal, timeout]) : timeout, id, body, headers);
    try {
      return schema.parse(await readJson(response));
    } catch { throw new CloudSandboxError("cursor_invalid_response", body !== undefined, id); }
  }

  async function list<T>(suffix: string, schema: z.ZodType<T>, options: PageOptions, archived?: boolean) {
    const { limit = 20, maxPages = 1 } = options;
    if (![limit, maxPages].every(n => Number.isInteger(n) && n >= 1 && n <= 100)) {
      throw new CloudSandboxError("invalid_cursor_page");
    }
    const query = new URLSearchParams({ limit: String(limit) });
    if (archived !== undefined) query.set("includeArchived", String(archived));
    const items: T[] = [];
    let nextCursor = options.cursor;
    const page = z.object({ items: z.array(schema).max(limit), nextCursor: z.string().min(1).optional() });
    for (let i = 0; i < maxPages; i++) {
      if (nextCursor !== undefined) query.set("cursor", nextCursor);
      const result = await json(suffix + "?" + query, page);
      items.push(...result.items);
      nextCursor = result.nextCursor;
      if (!nextCursor) break;
    }
    return { items, nextCursor, truncated: nextCursor !== undefined };
  }

  const getRun = (id: string, rid: string, signal?: AbortSignal) =>
    json(runPath(id, rid), runFor(id).refine(item => item.id === rid), id, undefined, signal);

  async function* streamRun(id: string, rid: string, options: StreamOptions = {}) {
    const suffix = runPath(id, rid) + "/stream";
    const { signal } = options;
    let resume = options.lastEventId;
    if (resume !== undefined) checkEventId(resume);
    // Reconnect once after a dropped stream. An event id is a cursor, not
    // a unique key: result and done may have the same one.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw new CloudSandboxError("cloud_sandbox_aborted");
      const idle = new AbortController();
      const deadline = setTimeout(() => idle.abort(), 60_000);
      const active = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
      try {
        const response = await request(suffix, active, id, undefined, {
          accept: "text/event-stream", ...(resume ? { "Last-Event-ID": resume } : {}),
        });
        for await (const event of frames(response, active)) {
          active.throwIfAborted();
          deadline.refresh();
          if (event.data.runId !== undefined && event.data.runId !== rid) throw new CloudSandboxError("cursor_run_mismatch");
          resume = event.id ?? resume;
          yield { source: "stream" as const, ...event };
          if (event.type === "done") return;
        }
      } catch (error) {
        if (signal?.aborted) throw new CloudSandboxError("cloud_sandbox_aborted");
        if (error instanceof CloudSandboxError) {
          if (error.status === 410 || (error.status ?? 0) >= 500) break;
          if (error.code !== "cursor_transport_unconfirmed") throw error;
        }
      } finally { clearTimeout(deadline); idle.abort(); }
      if (!resume) break;
    }
    // A snapshot is not a replay of missing deltas. Never infer completion
    // from agent state, or classify a future run status as success.
    try {
      while (true) {
        signal?.throwIfAborted();
        const snapshot = await getRun(id, rid, signal);
        signal?.throwIfAborted();
        yield { source: "poll" as const, type: "snapshot" as const, run: snapshot };
        if (!["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK"].includes(snapshot.status)) return;
        await sleep(3000, undefined, { signal });
      }
    } catch (error) {
      if (signal?.aborted) throw new CloudSandboxError("cloud_sandbox_aborted");
      throw error;
    }
  }

  type LaunchResult = { agent: z.infer<typeof agent>; run: z.infer<typeof run> };
  type LaunchRecord = {
    fingerprint: string;
    agentId: string;
    inFlight?: Promise<LaunchResult>;
    settled?: LaunchResult;
    uncertain?: boolean;
  };
  const launches = new Map<string, LaunchRecord>();

  function rememberLaunch(key: string, record: LaunchRecord) {
    if (launches.has(key)) launches.delete(key);
    launches.set(key, record);
    while (launches.size > MAX_IDEMPOTENT_LAUNCHES) {
      const oldest = launches.keys().next().value;
      if (oldest === undefined) break;
      launches.delete(oldest);
    }
  }

  return {
    async launch(input: CloudLaunch) {
      const { name, repos, workOnCurrentBranch, autoCreatePR, idempotencyKey } = input;
      if (idempotencyKey !== undefined) checkIdempotencyKey(idempotencyKey);
      const wirePrompt = prompt(input);
      if (name !== undefined && (!name.trim() || name.length > 100)) throw new CloudSandboxError("invalid_cursor_name");

      if (idempotencyKey === undefined) {
        const id = "bc-" + crypto.randomUUID();
        return json("", z.object({ agent: agent.refine(item => item.id === id), run: runFor(id) }), id, {
          ...wirePrompt, agentId: id, name, repos, workOnCurrentBranch, autoCreatePR,
        });
      }

      const fingerprint = launchFingerprint(input);
      const existing = launches.get(idempotencyKey);
      if (existing && existing.fingerprint !== fingerprint) {
        throw new CloudSandboxError("idempotency_key_conflict");
      }
      if (existing?.settled) return existing.settled;
      if (existing?.inFlight) return existing.inFlight;

      const id = existing?.agentId ?? deterministicAgentId(connection.id, idempotencyKey);
      const launchSchema = z.object({ agent: agent.refine(item => item.id === id), run: runFor(id) });
      const launchBody = { ...wirePrompt, agentId: id, name, repos, workOnCurrentBranch, autoCreatePR };

      const recoverExisting = async (): Promise<LaunchResult | null> => {
        let foundAgent: z.infer<typeof agent>;
        try {
          foundAgent = await json(path(id), agent.refine(item => item.id === id), id);
        } catch (error) {
          if (error instanceof CloudSandboxError && error.status === 404) return null;
          throw error;
        }
        const foundRun = foundAgent.latestRunId
          ? await getRun(id, foundAgent.latestRunId)
          : (await list(path(id) + "/runs", runFor(id), { limit: 1 })).items[0];
        if (!foundRun) throw new CloudSandboxError("cursor_invalid_response", true, id);
        return { agent: foundAgent, run: foundRun };
      };

      const attempt = (async (): Promise<LaunchResult> => {
        if (existing?.uncertain) {
          const recovered = await recoverExisting();
          if (recovered) return recovered;
        }
        try {
          return await json("", launchSchema, id, launchBody, undefined, { "idempotency-key": idempotencyKey });
        } catch (error) {
          if (error instanceof CloudSandboxError && error.code === "agent_id_conflict") {
            const recovered = await recoverExisting();
            if (recovered) return recovered;
          }
          throw error;
        }
      })();

      rememberLaunch(idempotencyKey, { fingerprint, agentId: id, inFlight: attempt });
      try {
        const launched = await attempt;
        rememberLaunch(idempotencyKey, { fingerprint, agentId: id, settled: launched });
        return launched;
      } catch (error) {
        if (error instanceof CloudSandboxError && error.uncertain) {
          rememberLaunch(idempotencyKey, { fingerprint, agentId: id, uncertain: true });
        } else if (launches.get(idempotencyKey)?.inFlight === attempt) {
          launches.delete(idempotencyKey);
        }
        throw error;
      }
    },
    listAgents: (options: PageOptions & { includeArchived?: boolean } = {}) => list("", agent, options, options.includeArchived),
    async getAgent(id: string) { return json(path(id), agent.refine(item => item.id === id), id); },
    async listRuns(id: string, options: PageOptions = {}) { return list(path(id) + "/runs", runFor(id), options); },
    async followUp(id: string, input: CloudPrompt) {
      return (await json(path(id) + "/runs", z.object({ run: runFor(id) }), id, prompt(input))).run;
    },
    async cancel(id: string, rid: string) {
      return json(runPath(id, rid) + "/cancel", z.object({ id: z.literal(rid) }), id, {});
    },
    async getRun(id: string, rid: string) { return getRun(id, rid); },
    streamRun,
  } satisfies CloudSandbox;
}
