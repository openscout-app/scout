import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { isMemoryRadarScope, type MemoryRadarQuery } from "@openscout/protocol";
import { FLEET_SCOPE_ERROR, fetchLocalFleetMemoryRadar, isRadarCursor } from "../../lib/core/memory-radar.ts";
import { memoryAgentWriter } from "../../lib/core/memory-writer.ts";
import { ScoutCliError } from "../../lib/shared/errors.ts";
import { deferred } from "../lazy.ts";

const memory = deferred(() => import("@openscout/runtime/memory"));
type MemoryStore = InstanceType<Awaited<ReturnType<typeof memory>>["MemoryStore"]>;
type MemoryEntry = NonNullable<ReturnType<MemoryStore["get"]>>;

export const SCOUT_MEMORY_TOOLS = ["memory_radar", "memory_search", "memory_get", "memory_policy", "memory_history", "memory_put", "memory_supersede", "memory_forget"] as const;

const SCOPE_TEXT = 'A scope is "operator", "project:<slug>", "role:<name>", "repo:<slug>", "repo:<owner>/<name>", "workspace:<slug>" or "room:<slug>" (lowercase letters, digits, ".", "_" or "-").';

const scope = z.string().min(1).max(206).describe(SCOPE_TEXT);
const trust = z.enum(["explicit", "receipt", "inferred"])
  .describe("explicit: the operator said it. receipt: backed by a PR, commit or flight. inferred: the agent concluded it.");
const ifRevision = z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Require the revision returned by memory_get; reread on conflict.");
const tags = z.array(z.string().min(1).max(64)).max(32);

export type MemoryToolDependencies = {
  /** Environment for the memory files and index. */
  env?: Record<string, string | undefined>;
  remotePrincipal?: boolean;
  fetchFleetRadar?: (query: MemoryRadarQuery) => ReturnType<typeof fetchLocalFleetMemoryRadar>;
  now?: () => number;
};

function result(value: unknown, compact = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, compact ? 0 : 2) }] };
}

const radarInput = z.strictObject({
  scopes: z.array(scope).min(1).max(16).describe(`Catch up only on these scopes. ${SCOPE_TEXT}`),
  fleet: z.boolean().optional().default(false)
    .describe("Query enrolled hosts through the local runtime (repo:*, workspace:*, role:*, room:* only). Reports live, cloud_fallback and unreachable hosts."),
  sinceCursor: z.string().min(1).max(64).optional().describe("Exclusive updatedAt watermark for one fleet scope."),
  fanoutTimeoutMs: z.number().int().min(50).max(5000).optional().describe("Per-host wait in fleet mode."),
  limit: z.number().int().min(1).max(100).default(20).describe("Maximum headers (per scope in fleet mode)."),
  maxBytes: z.number().int().min(1).max(16_384).default(4096)
    .describe("UTF-8 budget for the local headers array or per scope for fleet headers (excluding array framing)."),
});

function radarHeader(entry: MemoryEntry) {
  const { id, scope, title, pinned, workspaceId, ownerId, trust, sourceRef, verifiedAt, updatedAt, ttlAt } = entry;
  return { id, scope, title, pinned, workspaceId, ownerId, trust, sourceRef, verifiedAt, updatedAt, ttlAt,
    bodyBytes: Buffer.byteLength(entry.body) };
}

function memoryRadar(store: MemoryStore, { scopes, limit, maxBytes }: z.infer<typeof radarInput>) {
  // Look ahead one row to signal truncation without reading the whole store.
  const entries = store.list({ scopes, limit: limit + 1 });
  const headers: ReturnType<typeof radarHeader>[] = [];
  let bytes = 0;
  for (const entry of entries) {
    if (headers.length === limit) break;
    const header = radarHeader(entry);
    const size = Buffer.byteLength(JSON.stringify(header)) + (headers.length ? 1 : 2); // comma or brackets
    if (bytes + size > maxBytes) break;
    bytes += size;
    headers.push(header);
  }
  return { headers, bytes, maxBytes, truncated: headers.length < entries.length };
}

function failure(code: string, message: string) {
  return { content: [{ type: "text" as const, text: `${message} (${code})` }], isError: true };
}

async function fleetRadar(args: z.infer<typeof radarInput>, deps: MemoryToolDependencies) {
  if (deps.remotePrincipal) return failure("local_only", "Fleet memory radar requires a local caller.");
  const scopes = [...new Set(args.scopes)];
  if (!scopes.every(isMemoryRadarScope)) return failure("invalid_scope", FLEET_SCOPE_ERROR);
  if (args.sinceCursor !== undefined && (scopes.length !== 1 || !isRadarCursor(args.sinceCursor))) {
    return failure("invalid_cursor", "sinceCursor requires a numeric watermark and exactly one fleet scope.");
  }
  const fetchRadar = deps.fetchFleetRadar ?? (query => fetchLocalFleetMemoryRadar(query, { env: deps.env }));
  try {
    const results = await Promise.all(scopes.map(scope => fetchRadar({
      scope, maxHeaders: args.limit, maxBytes: args.maxBytes,
      sinceCursor: args.sinceCursor, fanoutTimeoutMs: args.fanoutTimeoutMs,
    })));
    return result({ mode: "fleet", scopes, results }, true);
  } catch (error) {
    const message = error instanceof ScoutCliError ? error.message : "Local runtime unavailable for fleet memory radar.";
    return failure("fleet_radar_failed", message + " Retry without fleet=true for local-only Markdown memory.");
  }
}

/** Local tools open a store per call. Only fleet radar requires the broker; live writer verification is best effort. */
export function registerMemoryTools(server: McpServer, deps: MemoryToolDependencies = {}): void {
  const now = deps.now ?? Date.now;
  const withStore = async (run: (store: MemoryStore) => unknown, options: { mutation?: boolean; autoMigrateLegacy?: boolean; compact?: boolean } = {}) => {
    const { MemoryStore, MemoryValidationError } = await memory();
    let store: MemoryStore | undefined;
    try {
      const writer = options.mutation && !deps.remotePrincipal ? await memoryAgentWriter(deps.env ?? process.env) : undefined;
      store = new MemoryStore({ env: deps.env, writer, autoMigrateLegacy: options.autoMigrateLegacy });
      return result(run(store), options.compact);
    } catch (error) {
      if (error instanceof MemoryValidationError) return failure(error.code, error.message);
      throw error;
    } finally {
      store?.close();
    }
  };

  server.registerTool(
    "memory_radar",
    {
      title: "Memory · Radar",
      description:
        "Catch up on scoped Markdown memory headers, not bodies. Local by default, pinned first; " +
        "use memory_get for local ids. Set fleet=true for ranked headers and per-host freshness across enrolled hosts.",
      inputSchema: radarInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      if (args.fleet) return fleetRadar(args, deps);
      if (args.sinceCursor !== undefined || args.fanoutTimeoutMs !== undefined) {
        return failure("invalid_query", "sinceCursor and fanoutTimeoutMs require fleet=true.");
      }
      return withStore((store) => memoryRadar(store, args), { autoMigrateLegacy: false, compact: true });
    },
  );

  server.registerTool(
    "memory_search",
    {
      title: "Memory · Search",
      description:
        "Full-text search of scoped Scout memory: durable notes shared across sessions and harnesses. " +
        "Results are ranked, newest first among equals, and leave out superseded, forgotten and expired entries unless includeSuperseded is set. " +
        "Read a hit in full with memory_get.",
      inputSchema: z.strictObject({
        query: z.string().min(1).max(500),
        scopes: z.array(scope).max(16).optional().describe(`Limit to these scopes. ${SCOPE_TEXT}`),
        limit: z.number().int().min(1).max(100).optional(),
        includeSuperseded: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => withStore((store) => ({
      hits: store.search(args.query, { scopes: args.scopes, limit: args.limit, includeSuperseded: args.includeSuperseded }),
    })),
  );

  server.registerTool(
    "memory_get",
    {
      title: "Memory · Get",
      description: "Read one memory entry by id, with its provenance (trust, sourceRef, verifiedAt) and state (supersededBy, forgottenAt).",
      inputSchema: z.strictObject({ id: z.string().min(1).max(128) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      const { MemoryValidationError, memoryEntryRevision } = await memory();
      return withStore((store) => {
        const entry = store.get(args.id);
        if (!entry) throw new MemoryValidationError("not_found", `no memory entry ${args.id}.`);
        return { ...entry, revision: memoryEntryRevision(entry) };
      });
    },
  );

  server.registerTool(
    "memory_history",
    {
      title: "Memory · History",
      description: "Newest local memory mutations and undo eligibility, without entry content. Undo and redaction are CLI only.",
      inputSchema: z.strictObject({
        scope: scope.optional(),
        entryId: z.string().min(1).max(128).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async args => withStore(store => ({ mutations: store.history(args) }), { autoMigrateLegacy: false }),
  );

  server.registerTool(
    "memory_policy",
    {
      title: "Memory · Policy",
      description: "Inspect agent writes in one scope. Only a direct operator terminal can change this with scout memory policy.",
      inputSchema: z.strictObject({ scope }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ scope }) => withStore(store => store.policy(scope), { autoMigrateLegacy: false }),
  );

  server.registerTool(
    "memory_put",
    {
      title: "Memory · Put",
      description:
        "Save a durable memory entry in one scope. Keep it short and factual, and say where it came from in sourceRef (a PR URL, commit, flight id, or \"operator\"). " +
        "To change an entry, use memory_supersede rather than putting a duplicate.",
      inputSchema: z.strictObject({
        scope,
        sensitive: z.boolean().optional(),
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(16_000),
        tags: tags.optional(),
        pinned: z.boolean().optional().describe("Pinned entries load first in the session hot block."),
        trust: trust.optional(),
        sourceRef: z.string().min(1).max(500).optional(),
        ttlHours: z.number().positive().max(24 * 365 * 5).optional().describe("Hide the entry after this many hours."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => withStore((store) => store.put({
      scope: args.scope,
      sensitive: args.sensitive,
      title: args.title,
      body: args.body,
      tags: args.tags,
      pinned: args.pinned,
      trust: args.trust,
      sourceRef: args.sourceRef ?? null,
      ttlAt: args.ttlHours === undefined ? null : Math.floor(now() + args.ttlHours * 3_600_000),
    }), { mutation: true }),
  );

  server.registerTool(
    "memory_supersede",
    {
      title: "Memory · Supersede",
      description:
        "Replace a memory entry with a corrected one in the same scope. The old entry stays readable by id and points to the new one; " +
        "tags, pin and expiry carry over unless given. An entry that is already superseded or forgotten is refused.",
      inputSchema: z.strictObject({
        ifRevision,
        id: z.string().min(1).max(128),
        sensitive: z.boolean().optional(),
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(16_000),
        tags: tags.optional(),
        pinned: z.boolean().optional(),
        trust: trust.optional(),
        sourceRef: z.string().min(1).max(500).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => withStore((store) => store.supersede(args.id, {
      ifRevision: args.ifRevision,
      sensitive: args.sensitive,
      title: args.title,
      body: args.body,
      tags: args.tags,
      pinned: args.pinned,
      trust: args.trust,
      sourceRef: args.sourceRef ?? null,
    }), { mutation: true }),
  );

  server.registerTool(
    "memory_forget",
    {
      title: "Memory · Forget",
      description: "Soft-delete a memory entry: it leaves search, lists and the hot block, and stays readable by id with forgottenAt set. Forgetting twice changes nothing.",
      inputSchema: z.strictObject({ id: z.string().min(1).max(128), ifRevision, sensitive: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args) => withStore((store) => store.forget(args.id, args.ifRevision, args.sensitive), { mutation: true }),
  );
}
