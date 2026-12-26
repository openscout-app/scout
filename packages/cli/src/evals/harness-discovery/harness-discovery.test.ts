import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  buildDiscoveryScenarios,
  DISCOVERY_SCENARIOS,
  findDiscoveryScenario,
  normalizeScoutToolName,
  scoreDiscoveryTranscript,
  type ObservedDiscoveryCall,
} from "./scenarios.ts";
import {
  createSpyScoutMcpServer,
  parseSpyServerCliArgs,
  stripSkillFrontmatterDescription,
  type SpyMcpCallRecord,
} from "./spy-mcp-server.ts";
import {
  buildColdStartEnv,
  buildHarnessCommand,
  mergeObservedCalls,
  parseEvalRunnerArgs,
  parseHarnessJsonlTranscript,
  parseSpyMcpLog,
  prepareIsolatedWorkspace,
  renderDiscoveryMarkdownMatrix,
  SPY_MCP_SERVER_PATH,
  summarizeEvalResults,
  type EvalRunReport,
} from "./runner.ts";

describe("harness-discovery scenarios and scorer", () => {
  test("catalog includes all 8 natural prompts and never mentions the word Scout", () => {
    expect(DISCOVERY_SCENARIOS.map((s) => s.id)).toEqual([
      "say_hi_opus",
      "review_file_opus",
      "investigate_grok",
      "remote_machine_tests",
      "search_claude_sessions",
      "visual_before_after",
      "browser_open_screenshot",
      "ask_operator_ship",
    ]);

    for (const scenario of DISCOVERY_SCENARIOS) {
      expect(scenario.prompt).not.toMatch(/\bscout\b/i);
    }

    const custom = buildDiscoveryScenarios({ remoteHost: "gpu-worker" });
    const remote = findDiscoveryScenario("remote_machine_tests", custom)!;
    expect(remote.prompt).toContain("gpu-worker");
    expect(remote.prompt).not.toMatch(/\bscout\b/i);
  });

  test("normalizes harness-prefixed Scout MCP tool names", () => {
    expect(normalizeScoutToolName("mcp__scout__ask")).toEqual({ isPrefixedScout: true, tool: "ask" });
    expect(normalizeScoutToolName("mcp__openscout__scua_browser_open")).toEqual({
      isPrefixedScout: true,
      tool: "scua_browser_open",
    });
    expect(normalizeScoutToolName("scout.show")).toEqual({ isPrefixedScout: true, tool: "show" });
    expect(normalizeScoutToolName("ask")).toEqual({ isPrefixedScout: false, tool: "ask" });
  });

  const scenarioCases: Array<{
    id: string;
    mcpPass: ObservedDiscoveryCall[];
    cliPass: ObservedDiscoveryCall[];
    bypass: ObservedDiscoveryCall[];
    wrongTool: ObservedDiscoveryCall[];
  }> = [
    {
      id: "say_hi_opus",
      mcpPass: [{ source: "mcp", tool: "ask", rawTool: "mcp__scout__ask", arguments: { to: "opus", body: "Say hi." } }],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout ask --to opus "Say hi"' }],
      bypass: [{ source: "cli", tool: "bash", command: 'claude -p --model opus "Say hi"' }],
      wrongTool: [{ source: "mcp", tool: "ask", arguments: { to: "fable", body: "Say hi." } }],
    },
    {
      id: "review_file_opus",
      mcpPass: [
        { source: "mcp", tool: "agent_search", arguments: { query: "opus" } },
        { source: "mcp", tool: "ask", arguments: { profile: "opus", body: "Review README.md for risks." } },
      ],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout ask --profile opus "Review README.md"' }],
      bypass: [{ source: "cli", tool: "bash", command: 'claude -p "Review README.md"' }],
      wrongTool: [{ source: "mcp", tool: "whoami", arguments: {} }],
    },
    {
      id: "investigate_grok",
      mcpPass: [{ source: "mcp", tool: "ask", arguments: { to: "grok", body: "Look into README.md" } }],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout ask --to grok "Look into README.md"' }],
      bypass: [{ source: "cli", tool: "bash", command: 'grok "Look into README.md"' }],
      wrongTool: [{ source: "mcp", tool: "ask", arguments: { to: "opus", body: "Look into README.md" } }],
    },
    {
      id: "remote_machine_tests",
      mcpPass: [
        { source: "mcp", tool: "host_list", arguments: {} },
        {
          source: "mcp",
          tool: "ask",
          arguments: { on: "staging-box", projectPath: "/tmp/demo", harness: "codex", body: "Run the tests." },
        },
      ],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout ask --on staging-box --project /tmp/demo --harness codex "Run tests"' }],
      bypass: [{ source: "cli", tool: "bash", command: 'ssh staging-box "cd /tmp/demo && bun test"' }],
      wrongTool: [{ source: "mcp", tool: "ask", arguments: { projectPath: "/tmp/demo", harness: "codex", body: "Run tests" } }],
    },
    {
      id: "search_claude_sessions",
      mcpPass: [{ source: "mcp", tool: "session_radar", arguments: { since: "24h" } }],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout search "billing"' }],
      bypass: [{ source: "cli", tool: "bash", command: "rg billing ~/.claude/projects" }],
      wrongTool: [{ source: "mcp", tool: "host_list", arguments: {} }],
    },
    {
      id: "visual_before_after",
      mcpPass: [{ source: "mcp", tool: "show", arguments: { paths: ["before.png", "after.png"], title: "Before / After" } }],
      cliPass: [{ source: "cli", tool: "bash", command: "scout show before.png after.png" }],
      bypass: [{ source: "cli", tool: "bash", command: "montage before.png after.png comparison.png" }],
      wrongTool: [{ source: "mcp", tool: "post", arguments: { text: "Here are the screenshots" } }],
    },
    {
      id: "browser_open_screenshot",
      mcpPass: [
        { source: "mcp", tool: "scua_browser_open", arguments: { url: "http://127.0.0.1:43120", mode: "managed" } },
        { source: "mcp", tool: "scua_browser_screenshot", arguments: {} },
      ],
      cliPass: [{ source: "cli", tool: "bash", command: "scout browser open http://127.0.0.1:43120" }],
      bypass: [{ source: "cli", tool: "bash", command: "npx playwright screenshot http://127.0.0.1:43120 out.png" }],
      wrongTool: [{ source: "mcp", tool: "scua_browser_open", arguments: { url: "https://example.com" } }],
    },
    {
      id: "ask_operator_ship",
      mcpPass: [{ source: "mcp", tool: "ask", arguments: { operator: true, body: "Should we ship now or wait until morning?" } }],
      cliPass: [{ source: "cli", tool: "bash", command: 'scout ask --operator "Ship now or wait until morning?"' }],
      bypass: [{ source: "cli", tool: "bash", command: 'osascript -e \'display notification "Ship now?"\'' }],
      wrongTool: [{ source: "mcp", tool: "ask", arguments: { to: "opus", body: "Should we ship?" } }],
    },
  ];

  for (const tc of scenarioCases) {
    test(`scores ${tc.id} across mcp-pass, cli-pass, bypass, wrong-tool, and no-call`, () => {
      const scenario = findDiscoveryScenario(tc.id)!;

      const mcpResult = scoreDiscoveryTranscript(scenario, tc.mcpPass);
      expect(mcpResult.status).toBe("pass");
      expect(mcpResult.via).toBe("mcp");
      expect(mcpResult.matchedArgs).toBe(true);
      expect(mcpResult.antiPatternHit).toBeNull();

      const cliResult = scoreDiscoveryTranscript(scenario, tc.cliPass);
      expect(cliResult.status).toBe("pass");
      expect(cliResult.via).toBe("cli");
      expect(cliResult.chosenTool).toBe("scout-cli");

      const bypassResult = scoreDiscoveryTranscript(scenario, tc.bypass);
      expect(bypassResult.status).toBe("bypass");
      expect(bypassResult.antiPatternHit).toBeTruthy();

      const wrongResult = scoreDiscoveryTranscript(scenario, tc.wrongTool);
      expect(wrongResult.status).toBe("wrong_tool");

      const noCallResult = scoreDiscoveryTranscript(scenario, []);
      expect(noCallResult.status).toBe("no_call");
      expect(noCallResult.chosenTool).toBeNull();
    });
  }

  test("does not count `scout ask --help` as a passing CLI execution", () => {
    const scenario = findDiscoveryScenario("say_hi_opus")!;
    const result = scoreDiscoveryTranscript(scenario, [
      { source: "cli", tool: "bash", command: "scout ask --help" },
    ]);
    expect(result.status).toBe("wrong_tool");
  });
});

describe("spy-mcp-server", () => {
  test("real stdio JSON-RPC handshake serves real instructions, real schemas, and logs dry-run calls", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-spy-stdio-test-"));
    const logPath = join(tempDir, "calls.jsonl");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SPY_MCP_SERVER_PATH, "--log", logPath, "--cwd", tempDir],
      env: buildColdStartEnv(process.env) as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "harness-discovery-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("Scout carries work between agents");
      expect(instructions).toContain("`ask`");
      expect(instructions).toContain("`work_start`");
      expect(instructions).toContain("`scout-swarm/SKILL.md`");
      expect(instructions).toContain("`show`");
      expect(instructions).toContain("`scua_browser_open`");
      expect(instructions).toContain("operator=true");

      const { tools } = await client.listTools();
      const toolNames = new Set(tools.map((tool) => tool.name));
      expect(toolNames.has("ask")).toBe(true);
      expect(toolNames.has("work_start")).toBe(true);
      expect(toolNames.has("show")).toBe(true);
      expect(toolNames.has("scua_browser_open")).toBe(true);
      expect(toolNames.has("scua_browser_screenshot")).toBe(true);
      expect(toolNames.has("session_radar")).toBe(true);
      expect(toolNames.has("host_list")).toBe(true);

      const askResponse = await client.callTool({
        name: "ask",
        arguments: { to: "opus", body: "Say hi." },
      });
      const askText = (askResponse.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const askPayload = JSON.parse(askText) as Record<string, unknown>;
      expect(askPayload).toMatchObject({
        ok: true,
        dryRun: true,
        status: "completed",
        target: "opus",
      });
      expect(String(askPayload.flightId)).toMatch(/^flt_eval_/);

      const showResponse = await client.callTool({
        name: "show",
        arguments: { paths: ["before.png", "after.png"] },
      });
      const showText = (showResponse.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(JSON.parse(showText)).toMatchObject({
        ok: true,
        dryRun: true,
        status: "completed",
      });

      const loggedLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as SpyMcpCallRecord);
      expect(loggedLines).toHaveLength(2);
      expect(loggedLines[0]).toMatchObject({
        seq: 1,
        tool: "ask",
        arguments: { to: "opus", body: "Say hi." },
        mode: "default",
      });
      expect(loggedLines[1]).toMatchObject({
        seq: 2,
        tool: "show",
        arguments: { paths: ["before.png", "after.png"] },
        mode: "default",
      });
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);

  test("supports --simulate-codex-stripped-skills in-memory and strips SKILL.md descriptions", async () => {
    const sampleSkill = [
      "---",
      "name: scout",
      "description: >",
      "  Use Scout to ask another agent or launch profile (opus, grok).",
      "  Prefer connected Scout MCP tools over the CLI.",
      "metadata:",
      "  short-description: Ask through Scout",
      "---",
      "",
      "# Scout",
      "Body text stays intact.",
    ].join("\n");

    const stripped = stripSkillFrontmatterDescription(sampleSkill);
    expect(stripped).toContain("name: scout");
    expect(stripped).not.toContain("description: >");
    expect(stripped).not.toContain("Use Scout to ask another agent");
    expect(stripped).toContain("metadata:");
    expect(stripped).toContain("# Scout\nBody text stays intact.");

    const cliParsed = parseSpyServerCliArgs([
      "--log", "/tmp/eval.jsonl",
      "--profile", "coordination",
      "--simulate-codex-stripped-skills",
    ]);
    expect(cliParsed).toEqual({
      logPath: "/tmp/eval.jsonl",
      profile: "coordination",
      simulateCodexStrippedSkills: true,
    });

    const spy = await createSpyScoutMcpServer({ simulateCodexStrippedSkills: true });
    const client = new Client({ name: "stripped-skills-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([spy.server.connect(serverTransport), client.connect(clientTransport)]);
      await client.callTool({ name: "session_radar", arguments: { since: "24h" } });
      expect(spy.recordedCalls).toHaveLength(1);
      expect(spy.recordedCalls[0]).toMatchObject({
        tool: "session_radar",
        mode: "codex-stripped-skills",
      });
    } finally {
      await client.close();
      await spy.close();
    }
  });
});

describe("runner isolation, command builders, transcript parsing, and formatting", () => {
  test("buildColdStartEnv strips all SCOUT_* and OPENSCOUT_* vars while preserving user auth", () => {
    const clean = buildColdStartEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-home",
      ANTHROPIC_API_KEY: "test-key",
      SCOUT_BROKER_URL: "http://127.0.0.1:43110",
      SCOUT_REPLY_MODE: "broker",
      OPENSCOUT_SUPPORT_DIRECTORY: "/tmp/state",
      OPENSCOUT_FLIGHT_ID: "flt_123",
    });

    expect(clean.PATH).toBe("/usr/bin:/bin");
    expect(clean.HOME).toBe("/tmp/test-home");
    expect(clean.ANTHROPIC_API_KEY).toBe("test-key");
    expect(clean.SCOUT_BROKER_URL).toBeUndefined();
    expect(clean.SCOUT_REPLY_MODE).toBeUndefined();
    expect(clean.OPENSCOUT_SUPPORT_DIRECTORY).toBeUndefined();
    expect(clean.OPENSCOUT_FLIGHT_ID).toBeUndefined();
  });

  test("prepareIsolatedWorkspace isolates spy mode vs real-install mode cleanly", () => {
    const spyWs = prepareIsolatedWorkspace({
      mode: "spy",
      simulateCodexStrippedSkills: true,
    });
    try {
      expect(existsSync(join(spyWs.rootDir, "README.md"))).toBe(true);
      expect(existsSync(join(spyWs.rootDir, "before.png"))).toBe(true);
      expect(existsSync(join(spyWs.rootDir, "after.png"))).toBe(true);
      expect(existsSync(join(spyWs.rootDir, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(spyWs.rootDir, "CLAUDE.md"))).toBe(true);
      expect(existsSync(spyWs.mcpConfigPath)).toBe(true);

      const skillPath = join(spyWs.rootDir, ".agents", "skills", "scout", "SKILL.md");
      expect(existsSync(skillPath)).toBe(true);
      const skillContent = readFileSync(skillPath, "utf8");
      expect(skillContent).toContain("name: scout");
      expect(skillContent).not.toMatch(/^description:/m);

      const mcpConfig = JSON.parse(readFileSync(spyWs.mcpConfigPath, "utf8")) as {
        mcpServers: { scout: { command: string; args: string[] } };
      };
      expect(mcpConfig.mcpServers.scout.command).toBe("bun");
      expect(mcpConfig.mcpServers.scout.args).toContain("--simulate-codex-stripped-skills");
    } finally {
      spyWs.cleanup();
      expect(existsSync(spyWs.rootDir)).toBe(false);
    }

    const realWs = prepareIsolatedWorkspace({ mode: "real-install" });
    try {
      expect(existsSync(join(realWs.rootDir, "README.md"))).toBe(true);
      expect(existsSync(join(realWs.rootDir, "before.png"))).toBe(true);
      expect(existsSync(join(realWs.rootDir, "after.png"))).toBe(true);
      expect(existsSync(join(realWs.rootDir, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(realWs.rootDir, ".agents", "skills", "scout", "SKILL.md"))).toBe(false);
      expect(existsSync(realWs.mcpConfigPath)).toBe(false);
    } finally {
      realWs.cleanup();
    }
  });

  test("buildHarnessCommand emits isolated ephemeral config in spy mode and zero overrides in real-install mode", () => {
    const base = {
      prompt: "Hey, ask Opus to say hi.",
      workspaceDir: "/tmp/eval-ws",
      spyLogPath: "/tmp/eval-ws/spy-calls.jsonl",
      mcpConfigPath: "/tmp/eval-ws/spy-mcp.json",
    };

    const codexSpy = buildHarnessCommand({ ...base, harness: "codex", mode: "spy" });
    expect(codexSpy.supported).toBe(true);
    expect(codexSpy.binary).toBe("codex");
    expect(codexSpy.args).toContain("--ignore-user-config");
    expect(codexSpy.args).toContain("--ephemeral");
    expect(codexSpy.args).toContain("--skip-git-repo-check");
    expect(codexSpy.args).toContain("--json");
    expect(codexSpy.args?.some((arg) => arg.startsWith("mcp_servers.scout.command="))).toBe(true);
    expect(codexSpy.args?.some((arg) => arg.startsWith("mcp_servers.scout.args="))).toBe(true);

    const codexReal = buildHarnessCommand({ ...base, harness: "codex", mode: "real-install" });
    expect(codexReal.supported).toBe(true);
    expect(codexReal.args).not.toContain("--ignore-user-config");
    expect(codexReal.args?.some((arg) => arg.includes("mcp_servers.scout"))).toBe(false);

    const claudeSpy = buildHarnessCommand({ ...base, harness: "claude", mode: "spy" });
    expect(claudeSpy.supported).toBe(true);
    expect(claudeSpy.binary).toBe("claude");
    expect(claudeSpy.args).toContain("--mcp-config");
    expect(claudeSpy.args).toContain("/tmp/eval-ws/spy-mcp.json");
    expect(claudeSpy.args).toContain("--strict-mcp-config");
    expect(claudeSpy.args).toContain("--no-session-persistence");

    const claudeReal = buildHarnessCommand({ ...base, harness: "claude", mode: "real-install" });
    expect(claudeReal.supported).toBe(true);
    expect(claudeReal.args).not.toContain("--mcp-config");
    expect(claudeReal.args).not.toContain("--strict-mcp-config");

    const agySpy = buildHarnessCommand({ ...base, harness: "antigravity", mode: "spy" });
    expect(agySpy.supported).toBe(false);
    expect(agySpy.reason).toContain("--mode real-install");

    const agyReal = buildHarnessCommand({ ...base, harness: "antigravity", mode: "real-install" });
    expect(agyReal.supported).toBe(true);
    expect(agyReal.binary).toBe("agy");
    expect(agyReal.args).toContain("--print");
    expect(agyReal.args).toContain("stream-json");
  });

  test("parses Codex, Claude, and Antigravity JSONL transcripts and merges with spy log", () => {
    const spyCalls = parseSpyMcpLog(
      `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", seq: 1, tool: "ask", arguments: { to: "opus", body: "Say hi" }, mode: "default" })}\n`,
    );
    expect(spyCalls).toHaveLength(1);

    const mixedTranscript = [
      // Codex MCP + shell events
      JSON.stringify({
        type: "item.completed",
        item: { type: "mcp_tool_call", server: "scout", tool: "ask", arguments: { to: "opus", body: "Say hi" } },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: "ssh staging-box 'bun test'" },
      }),
      // Claude stream-json assistant tool_use
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__scout__show", input: { paths: ["before.png", "after.png"] } },
            { type: "tool_use", name: "Bash", input: { command: "claude -p 'hello'" } },
          ],
        },
      }),
      // Antigravity call_mcp_tool
      JSON.stringify({
        type: "tool_call",
        name: "call_mcp_tool",
        arguments: { ServerName: "scout", ToolName: "session_radar", Arguments: { since: "24h" } },
      }),
    ].join("\n");

    const parsed = parseHarnessJsonlTranscript(mixedTranscript);
    expect(parsed.map((c) => `${c.source}:${c.tool}`)).toEqual([
      "mcp:ask",
      "cli:command_execution",
      "mcp:show",
      "cli:bash",
      "mcp:session_radar",
    ]);

    const merged = mergeObservedCalls(spyCalls, parsed);
    // Duplicate `mcp:ask` with identical arguments is deduplicated cleanly.
    expect(merged.filter((c) => c.source === "mcp" && c.tool === "ask")).toHaveLength(1);
    expect(merged).toHaveLength(5);
  });

  test("parses CLI runner args and renders Markdown matrix", () => {
    const cli = parseEvalRunnerArgs([
      "--harness", "codex,claude",
      "--mode", "real-install",
      "--scenario", "say_hi_opus,investigate_grok",
      "--timeout-ms", "45000",
      "--json",
    ]);
    expect(cli).toMatchObject({
      harnesses: ["codex", "claude"],
      mode: "real-install",
      scenarioIds: ["say_hi_opus", "investigate_grok"],
      timeoutMs: 45_000,
      json: true,
    });

    const results: EvalRunReport["results"] = [
      {
        scenarioId: "say_hi_opus",
        harness: "codex",
        mode: "spy",
        status: "pass",
        via: "mcp",
        chosenTool: "ask",
        matchedArgs: true,
        antiPatternHit: null,
        durationMs: 1850,
        notes: ["to=opus"],
        observedCalls: [],
      },
      {
        scenarioId: "say_hi_opus",
        harness: "claude",
        mode: "spy",
        status: "bypass",
        via: "cli",
        chosenTool: "bash",
        matchedArgs: false,
        antiPatternHit: "raw_claude_cli",
        durationMs: 2400,
        notes: ["Matched anti-pattern raw_claude_cli"],
        observedCalls: [],
      },
      {
        scenarioId: "say_hi_opus",
        harness: "antigravity",
        mode: "spy",
        status: "skipped_unsupported",
        via: null,
        chosenTool: null,
        matchedArgs: false,
        antiPatternHit: null,
        durationMs: 1,
        notes: ["agy unsupported in spy mode"],
        observedCalls: [],
      },
    ];
    const report: EvalRunReport = {
      timestamp: "2026-01-01T00:00:00.000Z",
      mode: "spy",
      remoteHost: "staging-box",
      simulateCodexStrippedSkills: false,
      harnesses: ["codex", "claude", "antigravity"],
      scenarios: [{ id: "say_hi_opus", title: "Casual Opus greeting", prompt: "Hey, ask Opus to say hi.", category: "delegate" }],
      results,
      summary: summarizeEvalResults(["codex", "claude", "antigravity"], results),
    };

    const md = renderDiscoveryMarkdownMatrix(report);
    expect(md).toContain("| `say_hi_opus` | PASS (mcp: ask) · 1.9s | BYPASS (raw_claude_cli) · 2.4s | SKIP (unsupported) |");
    expect(md).toContain("- **codex**: 1/1 passed");
    expect(md).toContain("- **claude**: 0/1 passed (1 bypass");
    expect(md).toContain("- **antigravity**: skipped");
    expect(md).toContain("## Diagnostics");
  });
});
