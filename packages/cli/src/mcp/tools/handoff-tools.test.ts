import { required } from "../../lib/shared/errors.ts";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { WorkHandoffConflict, WorkHandoffList, WorkHandoffRequest, WorkHandoffView } from "@openscout/protocol";

import { ScoutHandoffConflictError } from "../../lib/core/broker/handoff.ts";
import { codexProfile } from "../local-tool-profile.ts";
import { SCOUT_HANDOFF_APP_URI } from "../mcp-apps.ts";
import { createScoutMcpServer } from "../scout-mcp.ts";
import { formatHandoffRead, handoffNextSteps } from "../handoff-text.ts";

const view: WorkHandoffView = {
  workId: "work-1", title: "Ship the parser", state: "working", lead: { id: "fabric", name: "Fabric" }, claim: null, passes: 0,
  viewer: { id: "fabric", role: "lead", may: ["offer"] },
  context: [{ id: "task", kind: "task", label: "The task", detail: "Ship the parser", required: true }, { id: "files:cp-1", kind: "files", label: "Files to read", detail: "src/lexer.ts" }],
  contextHash: "hash-1", offer: null,
  candidates: [{ id: "harper", name: "Harper", label: "@harper", harness: "codex", model: null, project: "parser", state: "idle" }], moreCandidates: false,
};
const lead: WorkHandoffList["work"][number] = { workId: "work-1", title: "Ship the parser", state: "working", role: "lead", updatedAt: 1 };

type Options = Omit<Parameters<typeof createScoutMcpServer>[0], "defaultCurrentDirectory" | "dependencies">;
async function withServer(
  handlers: { read?: () => WorkHandoffView; list?: WorkHandoffList; apply?: (request: WorkHandoffRequest) => WorkHandoffView },
  run: (client: Client, reads: Array<{ workId: string; actorId: string; query?: string }>) => Promise<void>, options: Options = { env: { OPENSCOUT_MCP_PROFILE: "default,tasks" } },
) {
  const reads: Array<{ workId: string; actorId: string; query?: string }> = [];
  const server = createScoutMcpServer({
    defaultCurrentDirectory: "/tmp", ...options,
    dependencies: {
      resolveBrokerUrl: () => "http://127.0.0.1:1", resolveSenderId: async () => "fabric",
      readWorkHandoff: async (input) => { reads.push(input); return (handlers.read ?? (() => view))(); },
      listWorkHandoffs: async () => handlers.list ?? { work: [lead], more: false },
      applyWorkHandoff: async (request) => ({ ok: true, action: request.action, handoffId: "handoff-1", view: required(handlers.apply, "handlers")(request) }),
    },
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { await run(client, reads); } finally { await client.close(); await server.close(); }
}
const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;

test("task_handoff is a read that opens the card, and its text is enough without one", async () => {
  await withServer({}, async (client, reads) => {
    const tools = (await client.listTools()).tools;
    expect(tools.find((tool) => tool.name === "task_handoff")).toMatchObject({ annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: SCOUT_HANDOFF_APP_URI } } });
    for (const name of ["scout_handoff_snapshot", "scout_handoff_act"]) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({ inputSchema: { type: "object" }, _meta: { ui: { visibility: ["app"] } } });
    }
    expect((await client.readResource({ uri: SCOUT_HANDOFF_APP_URI })).contents[0].mimeType).toContain("mcp-app");

    // The only item needs no choice.
    const result = await client.callTool({ name: "task_handoff", arguments: { currentDirectory: "/tmp/parser" } });
    expect(reads).toEqual([{ workId: "work-1", actorId: "fabric" }]);
    expect(result.structuredContent).toMatchObject({ senderId: "fabric", work: null, handoff: { workId: "work-1" } });
    const text = textOf(result);
    expect(text).toContain("Fabric (fabric) has the lead.");
    expect(text).toContain("- [files:cp-1] Files to read: src/lexer.ts");
    expect(text).toContain("- harper: Harper, codex, parser, idle");
    expect(text).toContain('execute({"op":"handoff.offer","args":{"workId":"work-1","to":"<agent id>","contextHash":"hash-1"},"currentDirectory":"/tmp/parser"})');
  });
  const two = { work: [lead, { ...lead, workId: "work-2", role: "recipient" as const, offered: { id: "quill", name: "Quill" } }], more: false };
  await withServer({ list: two }, async (client, reads) => {
    expect(textOf(await client.callTool({ name: "task_handoff", arguments: {} }))).toContain("- work-2: Ship the parser (offered to you by Quill)");
    expect(reads).toEqual([]);
  });
});

test("the text names each state plainly, and only the calls the caller may make", () => {
  const offer = {
    id: "handoff-1", status: "pending" as const, from: { id: "fabric", name: "Fabric" }, to: { id: "harper", name: "Harper" }, offeredById: "fabric", offeredAt: 1,
    items: view.context.slice(0, 1), left: [{ id: "files:cp-1", kind: "files" as const, label: "Files to read" }], delivery: { state: "failed" as const, reason: "offline" },
  };
  const mine: WorkHandoffView = { ...view, offer, viewer: { id: "harper", role: "recipient", may: ["accept", "decline"], cannotOffer: "Only Fabric can." } };
  const text = formatHandoffRead({ senderId: "harper", work: null, more: false, handoff: mine, next: handoffNextSteps(mine) });
  expect(text).toContain("Offered to Harper (harper), who has not answered. The offer did not reach them: offline.");
  const uncertain = { ...mine, offer: { ...offer, delivery: { state: "unknown" as const } } };
  const receipt = formatHandoffRead({ senderId: "harper", work: null, more: false, handoff: uncertain, next: handoffNextSteps(uncertain) });
  expect(receipt).toContain("Delivery unconfirmed. The original offer is still open.");
  expect(receipt).not.toMatch(/did not reach|accepted the ask/);
  expect(text).toContain("Not sent: Files to read");
  expect(text).toContain('Take the lead: execute({"op":"handoff.accept","args":{"workId":"work-1","handoffId":"handoff-1"}})');
  expect(text).not.toContain("handoff.offer");
  expect(text).not.toContain("handoff.withdraw");
  expect(text).not.toContain("checkpoint_review");
  const proof = { id: "verification:old", kind: "verification" as const, label: "Checks", detail: "1 failed", ref: { checkpointId: "old" } };
  expect(handoffNextSteps({ ...mine, offer: { ...offer, items: [...offer.items, proof] } })[0])
    .toContain('checkpoint_review({"workId":"work-1","checkpointId":"old"})');
});

test("the card's buttons act as this session, never accept, and return what stands after a refusal", async () => {
  const sent: WorkHandoffRequest[] = [];
  const conflict: WorkHandoffConflict = { error: "The work changed since you looked, so nothing was sent.", code: "handoff_context_changed", workId: "work-1", hint: "Read it again." };
  await withServer({ apply: (request) => {
    sent.push(request);
    if (request.contextHash === "old") throw new ScoutHandoffConflictError(conflict);
    return view;
  } }, async (client) => {
    const act = (args: Record<string, unknown>) => client.callTool({ name: "scout_handoff_act", arguments: { workId: "work-1", ...args } });
    expect((await act({ action: "accept", handoffId: "handoff-1" })).isError).toBe(true);
    expect(textOf(await act({ action: "offer", to: "harper" }))).toContain("needs contextHash and requestId");
    expect(sent).toEqual([]);

    expect((await act({ action: "offer", to: "harper", contextHash: "hash-1", requestId: "click-1" })).structuredContent).toMatchObject({ handoff: { workId: "work-1" } });
    expect(sent).toEqual([{ action: "offer", workId: "work-1", to: "harper", contextHash: "hash-1", requestId: "click-1", actorId: "fabric" }]);
    const refused = await act({ action: "offer", to: "harper", contextHash: "old", requestId: "click-2" });
    expect(refused).toMatchObject({ isError: true, structuredContent: { conflict: "handoff_context_changed", handoff: { contextHash: "hash-1" } } });
    expect(textOf(refused)).toBe(conflict.error);
  });
});

test("local chats get the handoff card, and guests and the directory package do not", async () => {
  const listed = async (options: Options) => {
    let names: string[] = [], pages: string[] = [];
    await withServer({}, async (client) => {
      const tools = (await client.listTools()).tools;
      if (options.remotePrincipal) {
        expect(tools.some(tool => tool.name === "execute")).toBe(false);
        const review = tools.find(tool => tool.name === "checkpoint_review");
        if (review) expect(review.inputSchema.properties).not.toHaveProperty("workId");
      }
      names = tools.map((tool) => tool.name).filter((name) => name.includes("handoff")).sort();
      pages = (await client.listResources()).resources.map((resource) => resource.uri);
    }, options);
    return { names, page: pages.includes(SCOUT_HANDOFF_APP_URI) };
  };
  const all = ["scout_handoff_act", "scout_handoff_snapshot", "task_handoff"];
  for (const profile of ["default", "coordination", "lean,tasks", "default,chat,routing,operator,apps,tasks"]) {
    expect(await listed({ env: { OPENSCOUT_MCP_PROFILE: profile } })).toEqual({ names: all, page: true });
  }
  expect(await listed({ env: { OPENSCOUT_MCP_PROFILE: "lean" } })).toEqual({ names: [], page: false });
  expect(await listed({ env: { OPENSCOUT_MCP_PROFILE: "full" }, remotePrincipal: true })).toEqual({ names: [], page: false });
  expect(await listed({ env: {}, profile: codexProfile() })).toEqual({ names: all, page: true });
  expect(await listed({ env: {}, profile: codexProfile(true) })).toEqual({ names: [], page: false });
  expect(await listed({ env: { OPENSCOUT_MCP_PROFILE: "default,tasks" }, remotePrincipal: true })).toEqual({ names: [], page: false });
});
