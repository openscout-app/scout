import { required } from "../lib/shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import {
  A2UI_BASIC_CATALOG_ID,
  CHECKPOINT_SCHEMA,
  a2aCheckpointReviewParts,
  a2aTaskStateFromFlightState,
  a2aTextFromParts,
  deriveCheckpointMissingFlags,
  type A2APart,
  type A2UICreateSurfaceMessage,
  type A2UIMessage,
  type A2UIUpdateDataModelMessage,
  type CheckpointReviewModel,
  type ScoutCheckpoint,
} from "@openscout/protocol";
import {
  CHECKPOINT_REVIEW_INVALID_ERROR,
  CHECKPOINT_REVIEW_UNAVAILABLE_ERROR,
  checkpointReviewToolResult,
  readClientA2UIOffer,
} from "./checkpoint-review.ts";
import { registerScoutMcpApps, type ScoutMcpAppsDependencies } from "./mcp-apps.ts";

const HEAD_OID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE_OID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const BASIC_CATALOG_OFFER = {
  "1.0": {
    supportedCatalogIds: [A2UI_BASIC_CATALOG_ID],
  },
};

function makeFixtureCheckpoint(overrides: Partial<ScoutCheckpoint> = {}): ScoutCheckpoint {
  const subject: ScoutCheckpoint["subject"] = {
    vcs: "git",
    objectFormat: "sha1",
    head: HEAD_OID,
    base: BASE_OID,
    remotes: ["github.com/example/private"],
    branch: "sample",
    dirty: false,
    ...(overrides.subject ?? {}),
  };
  const checks: ScoutCheckpoint["checks"] = overrides.checks ?? [
    {
      command: "bun test",
      cwd: "packages/internal",
      exitCode: 0,
      revision: subject.head,
      evidence: "observed",
      durationMs: 250,
    },
    {
      command: "bun run typecheck",
      cwd: "packages/internal",
      exitCode: 1,
      revision: subject.head,
      evidence: "observed",
      durationMs: 700,
    },
  ];
  return {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1764790000000,
    subject,
    checks,
    assets: [],
    source: {
      kind: "session",
      harness: "codex",
      nativeSessionId: "ses-hidden-1",
      model: "hidden-model",
    },
    note: "Unapproved internal note",
    missing: overrides.missing ?? deriveCheckpointMissingFlags(subject, checks),
  };
}

const TOOL = "checkpoint_review";
const REVIEW = { id: "sample-review", outcome: "completed" } as const;
const OTHER_CATALOG = { "1.0": { supportedCatalogIds: ["https://example.invalid/other"] } };
const legacyOffer = (rendererCapabilities: unknown) => ({ a2ui: { rendererCapabilities } });
const sessionOffer = (rendererCapabilities: unknown) => ({
  extensions: { "org.a2ui/ui": { rendererCapabilities } },
});
const requestOffer = (offer: unknown) => ({
  "io.modelcontextprotocol/clientCapabilities": sessionOffer(offer),
});

async function withClient(
  deps: Pick<ScoutMcpAppsDependencies, "readCheckpointReview" | "readWorkVerification" | "readA2UIClientOffer">,
  capabilities: ClientCapabilities,
  run: (client: Client) => Promise<void>,
) {
  const server = new McpServer({ name: "review-server", version: "1" });
  registerScoutMcpApps(server, {
    getFlight: async () => null,
    readFlightTail: async () => [],
    listRecentFlights: async () => [],
    listShows: async () => [],
    ...deps,
  });
  const client = new Client({ name: "review-client", version: "1" }, { capabilities });
  const [reader, writer] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(writer), client.connect(reader)]);
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function call(client: Client, showId = "show-fixture", _meta?: Record<string, unknown>) {
  const result = await client.callTool({ name: TOOL, arguments: { showId }, _meta });
  // InMemoryTransport passes objects by reference. Check what a JSON client actually gets.
  return CallToolResultSchema.parse(JSON.parse(JSON.stringify(result)));
}

function uiMessages(result: CallToolResult): A2UIMessage[] {
  const ui = result._meta?.["org.a2ui/ui"] as { messages?: A2UIMessage[] } | undefined;
  expect(ui?.messages).toHaveLength(3);
  return required(ui?.messages, "messages");
}

const fixtureLoader = async () => ({ checkpoint: makeFixtureCheckpoint(), review: REVIEW });

describe("MCP checkpoint review", () => {
  test("registers the inline view only with a reader and keeps A2UI opt-in", async () => {
    await withClient({}, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
      expect((await client.listTools()).tools.some((t) => t.name === TOOL)).toBe(false);
      expect((await call(client)).isError).toBe(true);
    });
    await withClient({ readCheckpointReview: fixtureLoader }, {}, async (client) => {
      const tools = (await client.listTools()).tools.filter((t) => t.name === TOOL);
      expect(tools).toHaveLength(1);
      expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tools[0]?._meta).toMatchObject({ ui: { resourceUri: "ui://scout/verification.html" } });
      expect(client.getServerCapabilities()?.extensions?.["org.a2ui/ui"]).toBeUndefined();
    });
  });

  test("work reads are scoped to the requested task and pass, without leaking errors or substituting another result", async () => {
    const selectors: unknown[] = [];
    await withClient({
      readCheckpointReview: fixtureLoader,
      readWorkVerification: async selector => {
        selectors.push(selector);
        if (selector.workId === "missing") throw new Error("private detail");
        return {
          schema: "scout.work-verification/v1", workId: "work-1", asOf: 1, laneHeadCommit: null,
          history: [], selected: null, basis: "unverified",
        };
      },
    }, {}, async client => {
      const read = (args: Record<string, unknown>) => client.callTool({ name: TOOL, arguments: args });
      const empty = await read({ workId: "work-1" });
      expect(empty.structuredContent).toMatchObject({ workId: "work-1", selected: null });
      expect(empty.content).toMatchObject([{ text: expect.stringContaining("No checks recorded") }]);
      for (const bad of [{ workId: "work-1", showId: "show-1" }, {}, { checkpointId: "chk-1" }, { workId: "../other" }]) {
        expect((await read(bad)).isError).toBe(true);
      }
      expect(selectors).toHaveLength(1);
      const denied = await read({ workId: "missing" });
      expect(denied.isError).toBe(true);
      expect(denied.content).toEqual([{ type: "text", text: CHECKPOINT_REVIEW_UNAVAILABLE_ERROR }]);
      expect(await read({ workId: "work-2" })).toEqual(denied);
      expect(await read({ workId: "work-1", checkpointId: "chk-1" })).toEqual(denied);
      expect(selectors.at(-1)).toEqual({ workId: "work-1", checkpointId: "chk-1" });
    });
  });

  test("a real MCP call keeps the source, statuses and outcome identical in text, structure, A2UI and A2A", async () => {
    await withClient({ readCheckpointReview: fixtureLoader }, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
      const result = await call(client);
      expect(result.isError).toBe(false);
      const model = result.structuredContent as unknown as CheckpointReviewModel;
      expect(model.schema).toBe("scout.checkpoint-review/v1");
      expect(model.review).toEqual(REVIEW);
      expect(a2aTaskStateFromFlightState(model.review.outcome)).toBe("TASK_STATE_COMPLETED");
      expect(model.revision).toEqual({ head: HEAD_OID, base: BASE_OID, branch: "sample", dirty: false });
      expect(model.checks).toEqual([
        { label: "bun test", status: "passed", exitCode: 0, atHead: true },
        { label: "bun run typecheck", status: "failed", exitCode: 1, atHead: true },
      ]);
      const lines = {
        summary: "Review sample-review: completed. 1 of 2 checks passed.",
        checks: ["- passed: bun test", "- failed (exit 1): bun run typecheck"],
        revision: [`Revision ${HEAD_OID} (base ${BASE_OID}, branch sample, clean).`],
      };
      const text = [lines.summary, ...lines.checks, ...lines.revision].join("\n");
      expect(result.content).toEqual([{ type: "text", text }]);
      expect(model.lines).toEqual(lines);

      const messages = uiMessages(result);
      const { surfaceId } = (messages[0] as A2UICreateSurfaceMessage).createSurface;
      expect(surfaceId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
      expect((messages[2] as A2UIUpdateDataModelMessage).updateDataModel).toEqual({
        surfaceId, path: "/", value: { lines },
      });
      const parts: A2APart[] = a2aCheckpointReviewParts(text, model, BASIC_CATALOG_OFFER, surfaceId);
      expect(parts).toEqual([{ text }, { data: messages, metadata: { mimeType: "application/a2ui+json" } }]);
      expect(a2aTextFromParts(parts)).toBe(text);
      expect(JSON.stringify(result)).not.toMatch(/ses-hidden|internal|github\.com|hidden-model/);

      // A request mismatch wins over session support, but only for this call.
      for (const meta of [requestOffer(OTHER_CATALOG), legacyOffer(OTHER_CATALOG)]) {
        expect(await call(client, "show-fixture", meta)).toEqual({
          isError: false, content: result.content, structuredContent: result.structuredContent,
        });
      }
      const again = uiMessages(await call(client));
      expect((again[0] as A2UICreateSurfaceMessage).createSurface.surfaceId).not.toBe(surfaceId);
    });
  });

  test("the first nonempty request offer wins, never changes the next call, and cannot be supplied as a tool argument", async () => {
    await withClient({ readCheckpointReview: fixtureLoader }, {}, async (client) => {
      const plain = await call(client);
      expect(plain.isError).toBe(false);
      expect(plain._meta).toBeUndefined();
      const spoofed = await client.callTool({
        name: TOOL, arguments: { showId: "show-fixture", _meta: requestOffer(BASIC_CATALOG_OFFER) },
      });
      expect(CallToolResultSchema.parse(spoofed)).toEqual(plain);
      for (const meta of [
        requestOffer(BASIC_CATALOG_OFFER),
        legacyOffer(BASIC_CATALOG_OFFER),
        { ...requestOffer({}), ...legacyOffer(BASIC_CATALOG_OFFER) },
        { ...requestOffer(BASIC_CATALOG_OFFER), ...legacyOffer(OTHER_CATALOG) },
      ]) {
        const rich = await call(client, "show-fixture", meta);
        uiMessages(rich);
        expect(rich.content).toEqual(plain.content);
        expect(rich.structuredContent).toEqual(plain.structuredContent);
      }
      for (const meta of [
        { ...requestOffer(OTHER_CATALOG), ...legacyOffer(BASIC_CATALOG_OFFER) },
        requestOffer("invalid"),
        requestOffer({ "0.9": BASIC_CATALOG_OFFER["1.0"] }),
        requestOffer({ "1.0": { supportedCatalogIds: [null, A2UI_BASIC_CATALOG_ID] } }),
        undefined,
      ]) {
        expect(await call(client, "show-fixture", meta)).toEqual(plain);
      }
    });
  });

  test("ignores guessed keys, inherited and unwrapped offers; supports legacy session metadata", () => {
    expect(readClientA2UIOffer(undefined)).toBeUndefined();
    expect(readClientA2UIOffer({ experimental: sessionOffer(BASIC_CATALOG_OFFER).extensions })).toBeUndefined();
    expect(readClientA2UIOffer({ extensions: { "org.a2ui/ui": BASIC_CATALOG_OFFER } })).toBeUndefined();
    expect(readClientA2UIOffer(Object.create(sessionOffer(BASIC_CATALOG_OFFER)))).toBeUndefined();
    expect(readClientA2UIOffer(legacyOffer(BASIC_CATALOG_OFFER))).toEqual(BASIC_CATALOG_OFFER);
    expect(readClientA2UIOffer({
      ...sessionOffer(OTHER_CATALOG), ...legacyOffer(BASIC_CATALOG_OFFER),
    })).toEqual(OTHER_CATALOG);
  });

  test("an unavailable renderer falls back to text and structure, not a host error", async () => {
    const unavailable = () => { throw new Error("private renderer detail"); };
    for (const readA2UIClientOffer of [unavailable, async () => unavailable()]) {
      await withClient({
        readCheckpointReview: fixtureLoader, readA2UIClientOffer,
      }, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
        expect(await call(client)).toEqual(checkpointReviewToolResult(makeFixtureCheckpoint(), REVIEW));
      });
    }
  });

  test("missing and denied evidence are indistinguishable even when the loader throws", async () => {
    const reads: string[] = [];
    await withClient({
      readCheckpointReview: async ({ showId }) => {
        reads.push(showId);
        if (showId === "denied") throw new Error("private evidence path");
        return null;
      },
    }, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
      for (const showId of ["missing", "denied"]) {
        expect(await call(client, showId)).toEqual({
          isError: true, content: [{ type: "text", text: CHECKPOINT_REVIEW_UNAVAILABLE_ERROR }],
        });
      }
      for (const showId of ["", "  ", "../unexpected", "bad\u0000id", "x".repeat(201)]) {
        expect((await call(client, showId)).isError).toBe(true);
      }
      expect(reads).toEqual(["missing", "denied"]);
    });
  });

  test("missing fields, wrong revisions and oversized evidence return only the fixed invalid sentence", async () => {
    const fixture = makeFixtureCheckpoint();
    const check = fixture.checks[0];
    const invalid: Record<string, unknown> = {
      subject: { ...fixture, subject: undefined },
      missing: { ...fixture, missing: undefined },
      outcome: { ...fixture, approved: true },
      oid: { ...fixture, subject: { ...fixture.subject, head: "abbrev" } },
      mismatch: { ...fixture, checks: [{ ...check, revision: BASE_OID }] },
      absentExit: { ...fixture, checks: [{ ...check, exitCode: undefined }] },
      many: { ...fixture, checks: Array(33).fill(check) },
      command: { ...fixture, checks: [{ ...check, command: "x".repeat(1001) }] },
      note: { ...fixture, note: "x".repeat(4001) },
    };
    await withClient({
      readCheckpointReview: async ({ showId }) => ({
        checkpoint: invalid[showId] ?? fixture,
        review: showId === "no-id" ? { ...REVIEW, id: "" } : REVIEW,
      }),
    }, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
      for (const key of [...Object.keys(invalid), "no-id"]) {
        expect(await call(client, key)).toEqual({
          isError: true, content: [{ type: "text", text: CHECKPOINT_REVIEW_INVALID_ERROR }],
        });
      }
    });
  });

  test("no checks, unknown base and detached dirty state are explicit, not implied successes", async () => {
    const subject = { ...makeFixtureCheckpoint().subject, base: null, branch: null, dirty: true };
    const checkpoint = makeFixtureCheckpoint({ subject, checks: [] });
    await withClient({
      readCheckpointReview: async () => ({ checkpoint, review: { ...REVIEW, outcome: "cancelled" } }),
    }, sessionOffer(BASIC_CATALOG_OFFER), async (client) => {
      const result = await call(client);
      expect(result.isError).toBe(false);
      const lines = {
        summary: "Review sample-review: cancelled. 0 of 0 checks passed.",
        checks: ["No checks recorded."],
        revision: [
          `Revision ${HEAD_OID} (base unknown, branch detached, dirty).`,
          "Missing: base_unknown, no_checks, worktree_dirty.",
        ],
      };
      expect(result.structuredContent).toMatchObject({
        lines, checks: [], missing: ["base_unknown", "no_checks", "worktree_dirty"],
      });
      expect(result.content).toEqual([{ type: "text", text: [lines.summary, ...lines.checks, ...lines.revision].join("\n") }]);
      expect((uiMessages(result)[2] as A2UIUpdateDataModelMessage).updateDataModel.value).toEqual({ lines });
    });
  });

  test("an unbound pass is not evidence at HEAD, and cannot turn a failed review into success", async () => {
    const fixture = makeFixtureCheckpoint();
    const head = "f".repeat(64);
    const checkpoint = makeFixtureCheckpoint({
      subject: { ...fixture.subject, head, objectFormat: "sha256", base: null, dirty: true },
      checks: [{ ...fixture.checks[0], command: "env -i demo=withheld-value bun test", revision: null }],
    });
    await withClient({
      readCheckpointReview: async () => ({ checkpoint, review: { ...REVIEW, outcome: "failed" } }),
    }, {}, async (client) => {
      const [rich, plain] = await Promise.all([
        call(client, "show-fixture", requestOffer(BASIC_CATALOG_OFFER)),
        call(client),
      ]);
      expect(plain).toEqual({ isError: false, content: rich.content, structuredContent: rich.structuredContent });
      expect(rich.structuredContent).toMatchObject({
        review: { outcome: "failed" }, revision: { head, dirty: true },
        checks: [{ label: "Check 1 (command withheld)", status: "passed", exitCode: 0, atHead: null }],
      });
      const { lines } = (uiMessages(rich)[2] as A2UIUpdateDataModelMessage).updateDataModel.value;
      expect(rich.structuredContent?.lines).toEqual(lines);
      expect(lines.summary).toBe("Review sample-review: failed. 1 of 1 checks passed.");
      expect(lines.checks).toEqual(["- passed (revision unrecorded): Check 1 (command withheld)"]);
      expect(lines.revision[0]).toContain(head);
      expect(lines.revision[1]).toBe("Missing: base_unknown, worktree_dirty, check_unbound.");
      expect(rich.content).toEqual([{ type: "text", text: [lines.summary, ...lines.checks, ...lines.revision].join("\n") }]);
      expect(JSON.stringify(rich)).not.toContain("withheld-value");
    });
  });
});
