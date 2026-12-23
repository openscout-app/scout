import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { MemoryStore, MemoryValidationError } from "@openscout/runtime/memory";

export const SCOUT_MEMORY_TOOLS = ["memory_search", "memory_get", "memory_put", "memory_supersede", "memory_forget"] as const;

const SCOPE_TEXT = 'A scope is "operator", "project:<slug>" or "role:<name>" (lowercase letters, digits, ".", "_" or "-").';

const scope = z.string().min(1).max(160).describe(SCOPE_TEXT);
const trust = z.enum(["explicit", "receipt", "inferred"])
  .describe("explicit: the operator said it. receipt: backed by a PR, commit or flight. inferred: the agent concluded it.");
const tags = z.array(z.string().min(1).max(64)).max(32);

export type MemoryToolDependencies = {
  /** Environment for the default ledger path (OPENSCOUT_MEMORY_DB, OPENSCOUT_HOME). */
  env?: Record<string, string | undefined>;
  /** Open the ledger for one call. Overrides env. */
  openStore?: () => MemoryStore;
  now?: () => number;
};

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function failure(code: string, message: string) {
  return { content: [{ type: "text" as const, text: `${message} (${code})` }], isError: true };
}

/**
 * Register the scoped memory tools. Each call opens the local ledger, does one
 * thing and closes it, so the tools need no broker and no daemon.
 */
export function registerMemoryTools(server: McpServer, deps: MemoryToolDependencies = {}): void {
  const openStore = deps.openStore ?? (() => new MemoryStore(deps.env ? { env: deps.env } : {}));
  const now = deps.now ?? Date.now;
  const withStore = async (run: (store: MemoryStore) => unknown) => {
    let store: MemoryStore | undefined;
    try {
      store = openStore();
      return result(run(store));
    } catch (error) {
      if (error instanceof MemoryValidationError) return failure(error.code, error.message);
      throw error;
    } finally {
      store?.close();
    }
  };

  server.registerTool(
    "memory_search",
    {
      title: "Memory · Search",
      description:
        "Full-text search of scoped Scout memory: durable notes the operator, projects and roles keep across sessions and harnesses. " +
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
    async (args) => withStore((store) => {
      const entry = store.get(args.id);
      if (!entry) throw new MemoryValidationError("not_found", `no memory entry ${args.id}.`);
      return entry;
    }),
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
      title: args.title,
      body: args.body,
      tags: args.tags,
      pinned: args.pinned,
      trust: args.trust,
      sourceRef: args.sourceRef ?? null,
      ttlAt: args.ttlHours === undefined ? null : Math.floor(now() + args.ttlHours * 3_600_000),
    })),
  );

  server.registerTool(
    "memory_supersede",
    {
      title: "Memory · Supersede",
      description:
        "Replace a memory entry with a corrected one in the same scope. The old entry stays readable by id and points to the new one; " +
        "tags, pin and expiry carry over unless given. An entry that is already superseded or forgotten is refused.",
      inputSchema: z.strictObject({
        id: z.string().min(1).max(128),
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
      title: args.title,
      body: args.body,
      tags: args.tags,
      pinned: args.pinned,
      trust: args.trust,
      sourceRef: args.sourceRef ?? null,
    })),
  );

  server.registerTool(
    "memory_forget",
    {
      title: "Memory · Forget",
      description: "Soft-delete a memory entry: it leaves search, lists and the hot block, and stays readable by id with forgottenAt set. Forgetting twice changes nothing.",
      inputSchema: z.strictObject({ id: z.string().min(1).max(128) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args) => withStore((store) => store.forget(args.id)),
  );
}
