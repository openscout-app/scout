import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SCOUT_MCP_CORE_TOOL_CATALOG, SCOUT_MCP_LOCAL_DEFAULT_TOOLS } from "@openscout/protocol";
import { deriveOpenScoutInstanceLayout } from "@openscout/runtime/config";
import { SCOUTBOT_ROLE_CONFIG, buildCodexEndpointSessionOptions } from "@openscout/runtime/harnesses";
import { resolveScoutMcpCodexLaunch } from "../../../agent-sessions/src/codex-launch-config.ts";
import portableTools from "../../../mesh-extension/src/core-tools.json";

import {
  COMPUTER_PROFILE_TOOLS,
  COORDINATION_PROFILE_TOOLS,
  LOCAL_MCP_TOOL_GROUPS,
} from "./local-tool-profile.ts";
import { createScoutCommandContext } from "../cli/context.ts";
import { loadScoutCommandHandler } from "../cli/commands/index.ts";
import { parseMcpCommandOptions } from "../cli/commands/mcp.ts";
import { SCOUT_READ_ONLY_TOOLS } from "../lib/core/setup/agent-guide.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";
import { SCOUT_MCP_CORE_TOOLS } from "./transport/mesh-bridge.ts";

function launchConfigValue(args: string[], key: string) {
  const prefix = `${key}=`;
  const arg = args.find(value => value.startsWith(prefix));
  if (!arg) throw new Error(`Missing Codex launch setting: ${key}`);
  return JSON.parse(arg.slice(prefix.length));
}

async function withClient<T>(
  options: Pick<Parameters<typeof createScoutMcpServer>[0], "env" | "toolFilter">,
  run: (client: Client) => Promise<T>,
) {
  const server = createScoutMcpServer({ defaultCurrentDirectory: "/tmp", ...options });
  const client = new Client({ name: "catalog-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    return await run(client);
  } finally { await client.close(); await server.close(); }
}

const hosted = {
  env: { OPENSCOUT_MCP_PROFILE: "not-a-local-profile" }, // Ignored by the hosted filter.
  toolFilter: (name: string) => (SCOUT_MCP_CORE_TOOLS as readonly string[]).includes(name),
};

test("CLI and MCP announce send the same options and report broker status", async () => {
  const calls: unknown[] = [];
  const result = { ok: true, status: "queued", coalesced: 2 };
  const broker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      calls.push([request.method, new URL(request.url).pathname, await request.json()]);
      return Response.json(result);
    },
  });
  try {
    const env = { OPENSCOUT_BROKER_URL: broker.url.href };
    const lines: string[] = [];
    const context = createScoutCommandContext({ env, stdout: line => lines.push(line) });
    const run = await loadScoutCommandHandler("announce");
    await run(context, ["--help"]);
    expect(lines.pop()).toContain("scout announce");
    await expect(run(context, ["Ready", "--cue", "bad"])).rejects.toThrow("cue");
    await run(context, [" Ready ", "--cue", "done", "--priority", "urgent", "--source", "build", "--voice", "one", "--json"]);
    expect(JSON.parse(lines.pop()!)).toEqual(result);
    const input = { text: "Ready", cue: "done", priority: "urgent", source: "build", voiceId: "one" };
    await withClient({ env }, async client => {
      const response = await client.callTool({ name: "announce", arguments: input });
      expect(response.structuredContent).toEqual(result);
    });
    await run(context, ["Done"]);
    expect(lines).toEqual(["Announcement: queued"]);
    expect(calls).toEqual([input, input, { text: "Done" }].map(body => ["POST", "/v1/announce", body]));
  } finally {
    broker.stop(true);
  }
});

test("mcp:core catalog matches the tools the hosted bridge registers", () =>
  withClient(hosted, async client => {
    const { tools } = await client.listTools();
    const registered = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...registered.keys()].sort()).toEqual(SCOUT_MCP_CORE_TOOL_CATALOG.map((tool) => tool.name).sort());
    for (const entry of SCOUT_MCP_CORE_TOOL_CATALOG) {
      const tool = registered.get(entry.name)!;
      const portable = portableTools.find(candidate => candidate.name === entry.name)!;
      expect(portable.description).toBe(tool.description ?? "");
      expect({ name: entry.name, title: tool.title }).toEqual({ name: entry.name, title: entry.title });
      expect({ name: entry.name, readOnly: tool.annotations?.readOnlyHint === true })
        .toEqual({ name: entry.name, readOnly: entry.access === "read" });
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(entry.name.length).toBeLessThanOrEqual(64);
    }
    const portableFeedback = portableTools.find(tool => tool.name === "feedback_send")!;
    for (const tool of [registered.get("feedback_send")!, portableFeedback]) {
      expect(tool.inputSchema).toMatchObject({ properties: { noteOnly: { type: "boolean" } } });
    }
    const ask = registered.get("ask")!;
    const portableAsk = portableTools.find(tool => tool.name === "ask")!;
    expect(ask.inputSchema).toMatchObject({ properties: { on: { description: portableAsk.inputSchema.properties.on!.description } } });
    expect(portableAsk.inputSchema.properties.on!.description).toContain("e.g. build-host");
    for (const name of ["attachDiff", "attachFiles"] as const) {
      const description = portableAsk.inputSchema.properties[name]!.description;
      expect(description).toContain("local clients only");
      expect(ask.inputSchema).toMatchObject({ properties: { [name]: { description } } });
    }
  }));

// Include every tool prefix (not just the historical hosted prefixes), plus
// quoted or call-shaped references to single-word tools such as `where`.
const catalog: string[] = [...SCOUT_MCP_LOCAL_DEFAULT_TOOLS, ...Object.values(LOCAL_MCP_TOOL_GROUPS).flat(), "invocations_ask"];
const toolPrefixes = new Set([...catalog, "notify_", "consult_"].filter(n => n.includes("_")).map(n => n.split("_")[0]));

// Snake-case codes and states that share a tool domain prefix but name no tool.
const NOT_TOOLS = new Set(["host_agent_unsupported", "task_claimed"]);

// A word that is one of the describing tool's own arguments (`query`, `wait`) names that argument.
function mentionedTools(text: string, ownArguments: ReadonlySet<string> = new Set()): string[] {
  const names = [...text.matchAll(/\b([a-z]+_[a-z_]+)\b|`([a-z]+)`|\b([a-z]+)\(|\b(?:[Uu]se|[Cc]all) ([a-z]+)\b/g)]
    .map(match => match[1] ?? match[2] ?? match[3] ?? match[4]!)
    .filter(name => !NOT_TOOLS.has(name) && !ownArguments.has(name));
  return [...new Set(names.filter(name => catalog.includes(name) || (name.includes("_") && toolPrefixes.has(name.split("_")[0]!))))];
}

test.each([
  ["hosted", hosted],
  ["local default", { env: {} }],
  ["local coordination", { env: { OPENSCOUT_MCP_PROFILE: "coordination" } }],
  ["local coordination,query", { env: { OPENSCOUT_MCP_PROFILE: "coordination,query" } }],
  ["local computer", { env: { OPENSCOUT_MCP_PROFILE: "computer" } }],
  ...Object.keys(LOCAL_MCP_TOOL_GROUPS).map(group => [`local ${group}`, { env: { OPENSCOUT_MCP_PROFILE: group } }] as const),
] as const)(
  "%s descriptions never direct callers to an unavailable tool", (_, options) => withClient(options, async client => {
    const { tools } = await client.listTools();
    const exposed = new Set(tools.map((tool) => tool.name));
    for (const tool of tools) {
      const ownArguments = new Set(Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}));
      for (const name of mentionedTools(tool.description ?? "", ownArguments)) {
        expect({ tool: tool.name, mentions: name, exposed: exposed.has(name) }).toEqual({ tool: tool.name, mentions: name, exposed: true });
      }
    }
  }),
);

test.each([
  ["a normal local launch", undefined],
  ["a launch with shared HTTP configured", "http://127.0.0.1:49100/mcp"],
] as const)("Scoutbot can call every granted and prompted tool in %s", async (_, sharedUrl) => {
  const options = buildCodexEndpointSessionOptions({
    id: "endpoint.scoutbot", agentId: "scoutbot", nodeId: "node",
    transport: "codex_app_server", harness: "codex", state: "idle", cwd: "/tmp",
    metadata: sharedUrl
      ? {
          source: "scout-isolated-agent-session", isolatedExecution: true, threadId: "existing-thread",
          systemPrompt: "Old prompt with messages_send.",
          launchArgs: ["-c", 'mcp_servers.scout.enabled_tools=["messages_send"]'],
          model: "gpt-6-astra", reasoningEffort: "high",
        }
      : { source: "scoutbot", systemPrompt: SCOUTBOT_ROLE_CONFIG.systemPrompt },
  });
  const env = {
    ...options.env,
    OPENSCOUT_CLI_BIN: process.execPath,
    OPENSCOUT_MCP_SHARED_URL: sharedUrl,
    OPENSCOUT_MCP_PROFILE: "default",
  };
  // Mimic Codex's merged inventory even on build hosts without Codex.
  const home = mkdtempSync("/tmp/scout-catalog-");
  const executable = join(home, "codex");
  const inherited = sharedUrl ? [{ name: "scout", enabled: true }] : [];
  writeFileSync(executable, `#!/bin/sh
case "$*" in
  *"mcp_servers.scout_role.enabled=true"*"mcp list --json") echo '[{"name":"scout_role","enabled":true}]' ;;
  *"mcp list --json") echo '${JSON.stringify(inherited)}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const launch = await resolveScoutMcpCodexLaunch({
    currentDirectory: options.cwd,
    profiledScoutMcp: options.profiledScoutMcp,
    launchArgs: options.launchArgs,
    env,
    codexExecutable: executable,
  }).finally(() => rmSync(home, { recursive: true, force: true }));
  expect(launch.usesUrl).toBe(false);
  expect(launch.args.includes("mcp_servers.scout.enabled=false")).toBe(Boolean(sharedUrl));
  if (sharedUrl) {
    expect(options.threadId).toBe("existing-thread");
    expect(options.launchArgs.some(arg => arg.startsWith("mcp_servers.scout."))).toBe(false);
    expect(options.launchArgs).toEqual(expect.arrayContaining(['model="gpt-6-astra"', 'model_reasoning_effort="high"']));
  }

  const argv: string[] = launchConfigValue(launch.args, "mcp_servers.scout_role.args");
  expect(argv[0]).toBe("mcp");
  const { profile } = parseMcpCommandOptions(argv.slice(1), options.cwd, env);
  const allowlist: string[] = launchConfigValue(launch.args, "mcp_servers.scout_role.enabled_tools");
  expect(allowlist.sort()).toEqual([...SCOUTBOT_ROLE_CONFIG.grants.read, ...SCOUTBOT_ROLE_CONFIG.grants.write].sort());
  await withClient({ env, toolFilter: profile?.includes }, async client => {
    const { tools } = await client.listTools();
    const registered = new Map(tools.map(tool => [tool.name, tool]));
    for (const name of allowlist) expect(registered.has(name)).toBe(true);
    for (const name of mentionedTools(options.systemPrompt)) expect(allowlist).toContain(name);
    for (const name of SCOUTBOT_ROLE_CONFIG.grants.read) expect({ name, readOnly: registered.get(name)?.annotations?.readOnlyHint }).toEqual({ name, readOnly: true });
  });
});

test("Scoutbot's configured stdio server reads a turn attachment from its own Scout instance", async () => {
  // Keep the Unix socket path short enough on macOS. No installed broker is used.
  const home = mkdtempSync("/tmp/smcp-");
  // Each concurrent test process has its own socket directory on macOS.
  const instance = `mcp-test-${home.slice(-6).toLowerCase()}`;
  const layout = deriveOpenScoutInstanceLayout({ name: instance, home, env: {} });
  const replyFile = join(home, "reply.json");
  const replyContext = {
    mode: "broker_reply", fromAgentId: "operator", toAgentId: "scoutbot",
    conversationId: "c-test", messageId: "msg-test", replyToMessageId: "msg-test", replyPath: "final_response",
  };
  const text = "attachment from the test instance";
  const blobId = "a".repeat(64);
  const blob = { sha256: blobId, mediaType: "text/plain", byteSize: text.length };
  const client = new Client({ name: "scoutbot-stdio-test", version: "1" });
  mkdirSync(dirname(layout.brokerSocketPath), { recursive: true });
  const broker = Bun.serve({
    unix: layout.brokerSocketPath,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/health": return Response.json({ ok: true });
        case "/v1/head": return Response.json({ nodeId: "node-test", seq: 1, storeEpoch: "test:1" });
        case "/v1/node": return Response.json({ id: "node-test" });
        case "/v1/messages/msg-test": return Response.json({ message: {
          id: "msg-test", originNodeId: "node-test", actorId: "operator", conversationId: "c-test",
          attachments: [{ id: "text-test", mediaType: blob.mediaType, blob }],
        } });
        case "/v1/attachments/read":
          expect(await request.json()).toEqual({ actorId: "scoutbot", conversationId: "c-test", messageId: "msg-test", blobId, mode: "text" });
          return Response.json({ blobId, messageId: "msg-test", mediaType: blob.mediaType,
            byteSize: blob.byteSize, mode: "text", text, truncated: false, sourceTrust: "untrusted_attachment" });
        default: return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const options = buildCodexEndpointSessionOptions({
      id: "endpoint.scoutbot", agentId: "scoutbot", nodeId: "node-test",
      transport: "codex_app_server", harness: "codex", state: "idle", cwd: home,
      metadata: { source: "scoutbot" },
    });
    // Use the real source CLI without requiring a bundled dist build.
    const command = join(home, "scout");
    writeFileSync(command, `#!/usr/bin/env bun\nawait import(${JSON.stringify(resolve(import.meta.dir, "../main.ts"))});\n`, { mode: 0o755 });
    const parentEnv = {
      OPENSCOUT_CLI_BIN: command,
      OPENSCOUT_CLIENT_INSTANCE: instance,
      OPENSCOUT_REPLY_CONTEXT_FILE: replyFile,
      OPENSCOUT_BROKER_SOCKET_ONLY: "1",
    };
    const { args } = await resolveScoutMcpCodexLaunch({
      currentDirectory: options.cwd, env: parentEnv, profiledScoutMcp: options.profiledScoutMcp,
    });
    const config = (key: string) => launchConfigValue(args, `mcp_servers.scout_role.${key}`);
    const envVars: string[] = config("env_vars");
    expect(envVars).toEqual(expect.arrayContaining(["OPENSCOUT_CLIENT_INSTANCE", "OPENSCOUT_REPLY_CONTEXT_FILE", "OPENSCOUT_BROKER_SOCKET_ONLY"]));
    // Like Codex, the transport starts the child with its base environment plus
    // only the requested names. Do not pass parentEnv directly to the CLI.
    const forwarded = Object.fromEntries(Object.entries(parentEnv).filter(([key]) => envVars.includes(key)));
    await client.connect(new StdioClientTransport({
      command: config("command"), args: config("args"), cwd: config("cwd"),
      env: { HOME: home, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`, ...forwarded },
      stderr: "inherit",
    }));
    // Scoutbot starts before there is a turn; the running server must read the
    // context file at call time, not at startup.
    writeFileSync(replyFile, JSON.stringify(replyContext));
    expect(await client.callTool({ name: "attachment_read", arguments: { attachmentId: "text-test" } }))
      .toMatchObject({ structuredContent: { text, supported: true, sourceTrust: "untrusted_operator_attachment" } });
  } finally {
    await client.close();
    await broker.stop(true);
    rmSync(layout.brokerSocketPath, { force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("default, additive groups and full partition the actual local registrations", async () => {
  const names = (env: NodeJS.ProcessEnv) => withClient({ env }, async c => (await c.listTools()).tools.map(t => t.name).sort());
  const defaults = await names({});
  expect(defaults).toEqual([
    "agent_resolve", "agent_search", "announce", "artifact_view", "ask", "attachment_read", "board_read", "broker_feed",
    "checkpoint_review", "connection_status", "current_reply_context", "decision_read", "execute", "feedback_send", "flight_get",
    "host_list", "hub_hooks_preview", "hub_propose_change", "hub_status", "message_channel", "message_inbox", "notify", "providers", "reply",
    "room_convene", "room_convene_status", "room_read", "room_say",
    "scout_artifact_preview", "scout_board_snapshot", "scout_decisions_snapshot", "scout_events_wait", "scout_flight_cancel", "scout_flight_tail",
    "scout_handoff_act", "scout_handoff_snapshot",
    "scout_permission_review", "scout_radar_snapshot", "scout_rooms_reply", "scout_rooms_snapshot", "scout_session_peek",
    "scout_view_snapshot", "scout_viewport_control", "scout_viewport_snapshot", "scout_work_open", "scout_work_snapshot",
    "scua_act",
    "scua_browser_click", "scua_browser_close", "scua_browser_fill", "scua_browser_open", "scua_browser_profiles",
    "scua_browser_resize", "scua_browser_screenshot", "scua_browser_snapshot", "scua_browser_status", "scua_browser_tabs",
    "scua_drive_begin", "scua_drive_note", "scua_drive_release", "scua_drive_status", "scua_drive_wait", "scua_focus",
    "scua_inspect", "scua_layer_close", "scua_layer_open",
    "scua_layer_pip", "scua_layer_place", "scua_layer_record", "scua_layer_share", "scua_layer_snapshot", "scua_layer_status",
    "scua_screenshot", "scua_status", "scua_windows",
    "scua_wm_distribute", "scua_wm_place", "scua_wm_stage", "scua_wm_undo", "scua_wm_windows",
    "search", "session_attach_current", "session_peek", "session_radar", "show", "task_handoff", "view", "wait", "whoami", "work_start",
  ]);
  const legacyFlag = { OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK: "1" };
  expect(await names(legacyFlag)).toEqual(defaults);
  for (const [group, tools] of Object.entries(LOCAL_MCP_TOOL_GROUPS)) {
    expect(await names({ OPENSCOUT_MCP_PROFILE: group })).toEqual([...defaults, ...tools].sort());
  }
  expect(await names({ OPENSCOUT_MCP_PROFILE: "coordination" })).toEqual([...COORDINATION_PROFILE_TOOLS].sort());
  expect(await names({ OPENSCOUT_MCP_PROFILE: "coordination,query" })).toEqual([...COORDINATION_PROFILE_TOOLS, "query"].sort());
  expect(await names({ OPENSCOUT_MCP_PROFILE: "coordination,computer" })).toEqual(defaults);
  expect(await names({ OPENSCOUT_MCP_PROFILE: "computer" })).toEqual([...COMPUTER_PROFILE_TOOLS].sort());
  expect(await names({ OPENSCOUT_MCP_PROFILE: "computer,query" })).toEqual([...COMPUTER_PROFILE_TOOLS, "query"].sort());
  // An unrestricted full registration catches unclassified tools and duplicate group entries.
  expect(await names({ OPENSCOUT_MCP_PROFILE: "full" })).toEqual([...defaults, ...Object.values(LOCAL_MCP_TOOL_GROUPS).flat()].sort());
  expect(await names({ ...legacyFlag, OPENSCOUT_MCP_PROFILE: "full" })).toEqual([...catalog].sort());
});

test("default local registration exposes core view prompts and rejects calls to opt-in tools", () => withClient({ env: {} }, async client => {
  expect(client.getServerCapabilities()?.prompts).toBeDefined();
  expect((await client.listPrompts()).prompts.map(p => p.name).sort()).toEqual(["board", "brief", "inbox", "radar", "scout", "show"]);
  const result = await client.callTool({ name: "alias_list", arguments: {} });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("Tool alias_list not found");
}));

test("harness allowlists and attached-session prompts use the default local tools", () => withClient({ env: {} }, async client => {
  const { DEFAULT_CLAUDE_SCOUT_ALLOWED_TOOLS, buildAttachedSessionInvocationPrompt } = await import("@openscout/runtime/harnesses");
  const registered = new Map((await client.listTools()).tools.map(tool => [tool.name, tool]));
  const allowed = DEFAULT_CLAUDE_SCOUT_ALLOWED_TOOLS.filter(name => name.startsWith("mcp__scout__"))
    .map(name => name.replace("mcp__scout__", ""));
  expect(allowed.sort()).toEqual([...registered.keys()].sort());
  for (const name of SCOUT_READ_ONLY_TOOLS) expect({ name, readOnly: registered.get(name)?.annotations?.readOnlyHint }).toEqual({ name, readOnly: true });
  for (const metadata of [{}, { completion: { mode: "explicit" } }, { completion: { mode: "explicit" }, completionFlightId: "flight-contract" }]) {
    const prompt = buildAttachedSessionInvocationPrompt({
      origin: { source: "unknown" }, id: "inv-contract", requesterId: "operator", requesterNodeId: "node", targetAgentId: "scoutbot",
      action: "consult", task: "Review", conversationId: "conversation", messageId: "request",
      ensureAwake: true, stream: false, createdAt: 1, metadata,
      context: { scoutMessageAttachments: [{ id: "a", mediaType: "text/plain", url: "http://example.test/a" }] },
    }, "scoutbot");
    const names = [...prompt.matchAll(/`([a-z_]+)`|\bUse ([a-z]+_[a-z_]+) with/g)].map(match => match[1] ?? match[2]!);
    expect(names).toContain("attachment_read");
    if (metadata.completion) expect(names).toEqual(expect.arrayContaining(["current_reply_context", "reply"]));
    else expect(names).not.toContain("reply");
    for (const name of names) expect({ name, registered: registered.has(name) }).toEqual({ name, registered: true });
  }
}));

test("Hub tools are local by default and expose no decision mutation", () =>
  withClient({ env: {} }, async client => {
    const { tools } = await client.listTools();
    expect(tools.filter(tool => tool.name.startsWith("hub_")).map(tool => [tool.name, tool.annotations?.readOnlyHint]).sort())
      .toEqual([["hub_hooks_preview", true], ["hub_propose_change", false], ["hub_status", true]]);
    const propose = tools.find(tool => tool.name === "hub_propose_change");
    const changeKinds = ((propose?.inputSchema as { properties?: { change?: { anyOf?: Array<{ properties?: { kind?: { const?: string } } }>; oneOf?: Array<{ properties?: { kind?: { const?: string } } }> } } })?.properties?.change?.anyOf
      ?? (propose?.inputSchema as { properties?: { change?: { oneOf?: Array<{ properties?: { kind?: { const?: string } } }> } } })?.properties?.change?.oneOf
      ?? []).map(entry => entry.properties?.kind?.const);
    expect(changeKinds).toContain("computer-policy");
  }));
