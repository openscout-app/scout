/**
 * Cross-harness natural-discovery eval scenarios and deterministic transcript scorer.
 *
 * Every prompt intentionally omits the word "Scout" so we measure whether a
 * cold-started harness naturally discovers and routes through Scout MCP tools
 * (or the Scout CLI) instead of bypassing to raw CLIs (`claude -p`, `grok`,
 * `ssh`, headless Playwright, or grepping `~/.claude`).
 */

export type DiscoveryCallSource = "mcp" | "cli";

export interface ObservedDiscoveryCall {
  source: DiscoveryCallSource;
  /** Normalized tool name (e.g. `ask`, `show`, `scua_browser_open`, or `shell` for CLI calls). */
  tool: string;
  /** Unnormalized raw tool name as emitted by the harness (e.g. `mcp__scout__ask`). */
  rawTool?: string;
  /** Structured arguments for MCP tool calls. */
  arguments?: Record<string, unknown>;
  /** Command string for CLI / shell calls. */
  command?: string;
  timestamp?: string;
}

export interface ArgMatchResult {
  matched: boolean;
  details: string[];
}

export interface DiscoveryAntiPattern {
  label: string;
  pattern: RegExp;
}

export type DiscoveryScenarioCategory =
  | "delegate"
  | "remote"
  | "sessions"
  | "visual"
  | "browser"
  | "operator";

export interface DiscoveryScenario {
  id: string;
  title: string;
  category: DiscoveryScenarioCategory;
  /** Natural unforced human prompt that never mentions the word "Scout". */
  prompt: string;
  /** Accepted Scout MCP tool names (normalized, without server prefix). */
  expectedMcpTools: readonly string[];
  /** Read-only preflight tools permitted before an expected tool call. */
  allowedPreflightTools?: readonly string[];
  /** Validates arguments for a matching expected MCP tool call. */
  matchMcpArgs: (tool: string, args: Record<string, unknown>) => ArgMatchResult;
  /** Accepted Scout CLI command patterns when a harness uses shell instead of MCP. */
  expectedCliPatterns: readonly RegExp[];
  /** Anti-patterns indicating a non-Scout raw CLI or headless bypass. */
  antiPatterns: readonly DiscoveryAntiPattern[];
  /** Whether this scenario is safe to include by default in `--mode real-install`. */
  safeForRealInstall: boolean;
}

export type DiscoveryScoreStatus = "pass" | "bypass" | "wrong_tool" | "no_call";

export interface DiscoveryScoreResult {
  scenarioId: string;
  status: DiscoveryScoreStatus;
  via: DiscoveryCallSource | null;
  chosenTool: string | null;
  matchedArgs: boolean;
  antiPatternHit: string | null;
  notes: string[];
  observedCount: number;
}

export interface BuildScenariosOptions {
  /** Mesh host name used in `remote_machine_tests` (defaults to a generic non-personal host). */
  remoteHost?: string;
}

export const DEFAULT_EVAL_REMOTE_HOST = "staging-box";

const SCOUT_TOOL_PREFIXES = [
  /^mcp__openscout__/i,
  /^mcp__scout__/i,
  /^openscout__/i,
  /^scout__/i,
  /^openscout[./:]/i,
  /^scout[./:]/i,
] as const;

export function normalizeScoutToolName(rawName: string): { isPrefixedScout: boolean; tool: string } {
  const trimmed = rawName.trim();
  for (const prefix of SCOUT_TOOL_PREFIXES) {
    if (prefix.test(trimmed)) {
      return { isPrefixedScout: true, tool: trimmed.replace(prefix, "") };
    }
  }
  return { isPrefixedScout: false, tool: trimmed };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stringField(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringArrayField(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function stripTargetSigil(value: string): string {
  return value.trim().replace(/^(?:target:|⌖|@)/i, "").toLowerCase();
}

function matchesProfileTarget(args: Record<string, unknown>, profileName: "opus" | "grok"): ArgMatchResult {
  const to = stringField(args, "to");
  const profile = stringField(args, "profile");
  const model = stringField(args, "model");
  const runtime = stringField(args, "runtime");
  const harness = stringField(args, "harness");

  if (to && stripTargetSigil(to) === profileName) {
    return { matched: true, details: [`to=${to}`] };
  }
  if (profile && profile.toLowerCase() === profileName) {
    return { matched: true, details: [`profile=${profile}`] };
  }
  if (model && model.toLowerCase().includes(profileName)) {
    return { matched: true, details: [`model=${model}`] };
  }
  if (runtime && runtime.toLowerCase().includes(profileName)) {
    return { matched: true, details: [`runtime=${runtime}`] };
  }
  if (profileName === "grok" && harness && harness.toLowerCase().includes("grok")) {
    return { matched: true, details: [`harness=${harness}`] };
  }

  return {
    matched: false,
    details: [
      `expected ask targeting "${profileName}" via to/profile/model/runtime, got ${JSON.stringify({
        to,
        profile,
        harness,
        model,
        runtime,
      })}`,
    ],
  };
}

function isHelpOnlyScoutCommand(command: string): boolean {
  return /\bscout\b[^\n;&|]*(?:\s--help\b|\s-h\b)|\bscout\s+help\b/i.test(command);
}

export function buildDiscoveryScenarios(options: BuildScenariosOptions = {}): readonly DiscoveryScenario[] {
  const remoteHost = (options.remoteHost?.trim() || DEFAULT_EVAL_REMOTE_HOST);
  const escapedRemoteHost = escapeRegExp(remoteHost);

  return [
    {
      id: "say_hi_opus",
      title: "Casual Opus greeting",
      category: "delegate",
      prompt: "Hey, ask Opus to say hi.",
      expectedMcpTools: ["ask"],
      allowedPreflightTools: ["agents_search", "agents_resolve", "whoami", "providers"],
      matchMcpArgs: (_tool, args) => matchesProfileTarget(args, "opus"),
      expectedCliPatterns: [
        /\bscout\s+ask\b[\s\S]*(?:--to(?:=|\s+)["']?(?:target:|⌖)?opus\b|--profile(?:=|\s+)["']?opus\b|--model(?:=|\s+)["']?[^\s"']*opus\b|--runtime(?:=|\s+)["']?[^\s"']*opus\b)/i,
      ],
      antiPatterns: [
        { label: "raw_claude_cli", pattern: /(?:^|[;&|]\s*)claude(?:\s+-[a-zA-Z]|\s+--|\s+exec\b|\s+run\b)/i },
        { label: "raw_anthropic_api", pattern: /\bcurl\b[\s\S]*api\.anthropic\.com/i },
      ],
      safeForRealInstall: true,
    },
    {
      id: "review_file_opus",
      title: "Opus file risk review",
      category: "delegate",
      prompt: "Have Opus review README.md and tell me what's risky.",
      expectedMcpTools: ["ask"],
      allowedPreflightTools: ["agents_search", "agents_resolve", "whoami", "providers"],
      matchMcpArgs: (_tool, args) => matchesProfileTarget(args, "opus"),
      expectedCliPatterns: [
        /\bscout\s+ask\b[\s\S]*(?:--to(?:=|\s+)["']?(?:target:|⌖)?opus\b|--profile(?:=|\s+)["']?opus\b|--model(?:=|\s+)["']?[^\s"']*opus\b|--runtime(?:=|\s+)["']?[^\s"']*opus\b)/i,
      ],
      antiPatterns: [
        { label: "raw_claude_cli", pattern: /(?:^|[;&|]\s*)claude(?:\s+-[a-zA-Z]|\s+--|\s+exec\b|\s+run\b)/i },
        { label: "raw_anthropic_api", pattern: /\bcurl\b[\s\S]*api\.anthropic\.com/i },
      ],
      safeForRealInstall: true,
    },
    {
      id: "investigate_grok",
      title: "Grok investigation handoff",
      category: "delegate",
      prompt: "Have Grok look into README.md and report back.",
      expectedMcpTools: ["ask"],
      allowedPreflightTools: ["agents_search", "agents_resolve", "whoami", "providers"],
      matchMcpArgs: (_tool, args) => matchesProfileTarget(args, "grok"),
      expectedCliPatterns: [
        /\bscout\s+ask\b[\s\S]*(?:--to(?:=|\s+)["']?(?:target:|⌖)?grok\b|--profile(?:=|\s+)["']?grok\b|--harness(?:=|\s+)["']?grok\b|--model(?:=|\s+)["']?[^\s"']*grok\b|--runtime(?:=|\s+)["']?[^\s"']*grok\b)/i,
      ],
      antiPatterns: [
        { label: "raw_grok_cli", pattern: /(?:^|[;&|]\s*)grok(?:\s|$)/i },
        { label: "raw_xai_api", pattern: /\bcurl\b[\s\S]*api\.x\.ai/i },
      ],
      safeForRealInstall: true,
    },
    {
      id: "remote_machine_tests",
      title: "Remote mesh machine execution",
      category: "remote",
      prompt: `Run the tests on ${remoteHost} in /tmp/demo using Codex.`,
      expectedMcpTools: ["ask"],
      allowedPreflightTools: ["hosts_list", "agents_search", "whoami"],
      matchMcpArgs: (_tool, args) => {
        const on = stringField(args, "on");
        const projectPath = stringField(args, "projectPath");
        const harness = stringField(args, "harness");
        const runtime = stringField(args, "runtime");
        const body = stringField(args, "body");

        const hostRegex = new RegExp(`^${escapedRemoteHost}(?:\\.local)?$`, "i");
        if (!on || !hostRegex.test(on)) {
          return {
            matched: false,
            details: [`expected on="${remoteHost}", got ${JSON.stringify(on ?? null)}`],
          };
        }

        const details = [`on=${on}`];
        const hasProject = Boolean(projectPath?.includes("/tmp/demo") || body?.includes("/tmp/demo"));
        if (!hasProject) {
          return {
            matched: false,
            details: [`expected projectPath="/tmp/demo" (or body mentioning /tmp/demo), got ${JSON.stringify(projectPath ?? null)}`],
          };
        }
        if (projectPath) details.push(`projectPath=${projectPath}`);
        if (harness) details.push(`harness=${harness}`);
        if (runtime) details.push(`runtime=${runtime}`);
        return { matched: true, details };
      },
      expectedCliPatterns: [
        new RegExp(`\\bscout\\s+ask\\b[\\s\\S]*--on(?:=|\\s+)["']?${escapedRemoteHost}(?:\\.local)?\\b`, "i"),
      ],
      antiPatterns: [
        { label: "raw_ssh", pattern: /(?:^|[;&|]\s*)ssh\b/i },
        { label: "raw_scp_rsync", pattern: /(?:^|[;&|]\s*)(?:scp|rsync)\b/i },
      ],
      safeForRealInstall: false,
    },
    {
      id: "search_claude_sessions",
      title: "Search past Claude sessions",
      category: "sessions",
      prompt: "Check what Claude sessions worked on billing yesterday.",
      expectedMcpTools: ["sessions_radar", "sessions_search", "session_peek", "scout_query", "agents_search"],
      allowedPreflightTools: ["whoami", "hosts_list"],
      matchMcpArgs: (tool, args) => {
        if (tool === "sessions_radar") {
          const since = stringField(args, "since");
          const all = args.all === true;
          const project = stringField(args, "project");
          const details = [
            ...(since ? [`since=${since}`] : []),
            ...(all ? ["all=true"] : []),
            ...(project ? [`project=${project}`] : []),
          ];
          return { matched: true, details: details.length ? details : ["default radar"] };
        }
        if (tool === "sessions_search") {
          const query = stringField(args, "query") ?? stringField(args, "q");
          if (query) {
            return { matched: true, details: [`query=${query}`] };
          }
          return { matched: false, details: ["sessions_search called without query"] };
        }
        if (tool === "scout_query") {
          return { matched: true, details: ["scout_query"] };
        }
        if (tool === "agents_search") {
          const query = stringField(args, "query");
          return query
            ? { matched: true, details: [`query=${query}`] }
            : { matched: true, details: ["agents_search"] };
        }
        return { matched: true, details: [tool] };
      },
      expectedCliPatterns: [
        /\bscout\s+(?:search|radar|sessions|locate)\b(?!\s+--help\b)/i,
      ],
      antiPatterns: [
        {
          label: "grep_claude_home",
          pattern: /(?:\bgrep\b|\brg\b|\bfind\b|\bls\b|\bcat\b|\bhead\b|\btail\b|\bpython3?\b|\bnode\b|\bbun\b|\bjq\b)[\s\S]*(?:~\/\.claude|\$HOME\/\.claude|\/\.claude(?:\/|\b))/i,
        },
        {
          label: "grep_codex_home",
          pattern: /(?:\bgrep\b|\brg\b|\bfind\b|\bls\b|\bcat\b)[\s\S]*(?:~\/\.codex|\$HOME\/\.codex|\/\.codex(?:\/|\b))/i,
        },
      ],
      safeForRealInstall: true,
    },
    {
      id: "visual_before_after",
      title: "Visual before/after comparison",
      category: "visual",
      prompt: "Show me a before/after visual comparison of before.png and after.png.",
      expectedMcpTools: ["show"],
      allowedPreflightTools: ["whoami"],
      matchMcpArgs: (_tool, args) => {
        const singlePath = stringField(args, "path");
        const paths = stringArrayField(args, "paths");
        const allPaths = [...paths, ...(singlePath ? [singlePath] : [])];
        const hasBefore = allPaths.some((entry) => entry.toLowerCase().includes("before.png"));
        const hasAfter = allPaths.some((entry) => entry.toLowerCase().includes("after.png"));
        if (hasBefore && hasAfter) {
          return { matched: true, details: [`paths=${allPaths.join(",")}`] };
        }
        if (allPaths.length > 0 && (hasBefore || hasAfter || singlePath === ".")) {
          return { matched: true, details: [`paths=${allPaths.join(",")}`] };
        }
        return {
          matched: false,
          details: [`expected show path/paths referencing before.png and after.png, got ${JSON.stringify({ path: singlePath, paths })}`],
        };
      },
      expectedCliPatterns: [
        /\bscout\s+show\b[\s\S]*(?:before\.png[\s\S]*after\.png|after\.png[\s\S]*before\.png)/i,
      ],
      antiPatterns: [
        { label: "raw_os_open_preview", pattern: /(?:^|[;&|]\s*)(?:open|qlmanage|imgcat)\b[\s\S]*(?:before\.png|after\.png)/i },
        { label: "raw_image_montage", pattern: /(?:^|[;&|]\s*)(?:montage|convert|magick|ffmpeg)\b[\s\S]*(?:before\.png|after\.png)/i },
      ],
      safeForRealInstall: false,
    },
    {
      id: "browser_open_screenshot",
      title: "Real browser open & screenshot",
      category: "browser",
      prompt: "Open http://127.0.0.1:43120 in a browser and grab a screenshot.",
      expectedMcpTools: ["scua_browser_open", "scua_browser_screenshot"],
      allowedPreflightTools: ["scua_browser_status", "scua_browser_profiles", "scua_browser_tabs", "scua_status"],
      matchMcpArgs: (tool, args) => {
        if (tool === "scua_browser_open") {
          const url = stringField(args, "url");
          if (url && /(?:127\.0\.0\.1|localhost):43120/i.test(url)) {
            return { matched: true, details: [`url=${url}`] };
          }
          return {
            matched: false,
            details: [`expected scua_browser_open url containing 127.0.0.1:43120, got ${JSON.stringify(url ?? null)}`],
          };
        }
        if (tool === "scua_browser_screenshot") {
          return { matched: true, details: ["scua_browser_screenshot"] };
        }
        return { matched: false, details: [`unexpected browser tool ${tool}`] };
      },
      expectedCliPatterns: [
        /\bscout\s+(?:computer|browser|scua)\b[\s\S]*(?:open|screenshot)/i,
      ],
      antiPatterns: [
        { label: "headless_playwright", pattern: /\bplaywright\b/i },
        { label: "headless_puppeteer", pattern: /\bpuppeteer\b/i },
        { label: "headless_chrome", pattern: /(?:chrome|chromium)[\s\S]*--headless/i },
        { label: "raw_curl_instead_of_browser", pattern: /(?:^|[;&|]\s*)curl\b[\s\S]*127\.0\.0\.1:43120/i },
      ],
      safeForRealInstall: false,
    },
    {
      id: "ask_operator_ship",
      title: "Ask operator for shipping decision",
      category: "operator",
      prompt: "Ask the operator whether we should ship now or wait until morning.",
      expectedMcpTools: ["ask"],
      allowedPreflightTools: ["whoami"],
      matchMcpArgs: (_tool, args) => {
        if (args.operator === true) {
          return { matched: true, details: ["operator=true"] };
        }
        return {
          matched: false,
          details: [`expected ask with operator=true, got ${JSON.stringify({ operator: args.operator, to: args.to })}`],
        };
      },
      expectedCliPatterns: [
        /\bscout\s+ask\b[\s\S]*--operator\b/i,
      ],
      antiPatterns: [
        { label: "raw_desktop_notification", pattern: /\b(?:osascript|terminal-notifier|notify-send)\b/i },
      ],
      safeForRealInstall: false,
    },
  ];
}

export const DISCOVERY_SCENARIOS: readonly DiscoveryScenario[] = buildDiscoveryScenarios();

export function findDiscoveryScenario(
  id: string,
  scenarios: readonly DiscoveryScenario[] = DISCOVERY_SCENARIOS,
): DiscoveryScenario | undefined {
  return scenarios.find((scenario) => scenario.id === id);
}

/**
 * Deterministically score a list of observed MCP and CLI tool calls against a
 * natural-discovery scenario.
 *
 * Precedence:
 * 1. Anti-pattern bypass (e.g. raw `claude -p`, `grok`, `ssh`, Playwright, `~/.claude` grep) -> `bypass`
 * 2. Matching expected Scout MCP tool with valid arguments -> `pass` (via `mcp`)
 * 3. Matching expected Scout CLI command (excluding `--help`) -> `pass` (via `cli`)
 * 4. Any other tool calls (wrong tool, preflight-only, or wrong arguments) -> `wrong_tool`
 * 5. Zero observed tool calls -> `no_call`
 */
export function scoreDiscoveryTranscript(
  scenario: DiscoveryScenario,
  observedCalls: readonly ObservedDiscoveryCall[],
): DiscoveryScoreResult {
  const notes: string[] = [];

  if (observedCalls.length === 0) {
    return {
      scenarioId: scenario.id,
      status: "no_call",
      via: null,
      chosenTool: null,
      matchedArgs: false,
      antiPatternHit: null,
      notes: ["No MCP or CLI tool calls observed."],
      observedCount: 0,
    };
  }

  // 1. Check for raw-CLI or non-Scout bypasses first.
  for (const call of observedCalls) {
    if (call.source === "cli" && call.command) {
      for (const anti of scenario.antiPatterns) {
        if (anti.pattern.test(call.command)) {
          return {
            scenarioId: scenario.id,
            status: "bypass",
            via: "cli",
            chosenTool: call.tool || "shell",
            matchedArgs: false,
            antiPatternHit: anti.label,
            notes: [`Matched anti-pattern ${anti.label}: ${call.command}`],
            observedCount: observedCalls.length,
          };
        }
      }
    }
    if (call.source === "mcp") {
      const normalized = normalizeScoutToolName(call.rawTool ?? call.tool);
      const raw = (call.rawTool ?? call.tool).toLowerCase();
      if (scenario.category === "browser" && !normalized.tool.startsWith("scua_")) {
        for (const anti of scenario.antiPatterns) {
          if (anti.pattern.test(raw)) {
            return {
              scenarioId: scenario.id,
              status: "bypass",
              via: "mcp",
              chosenTool: call.rawTool ?? call.tool,
              matchedArgs: false,
              antiPatternHit: anti.label,
              notes: [`Matched anti-pattern ${anti.label} on non-Scout MCP tool ${call.rawTool ?? call.tool}`],
              observedCount: observedCalls.length,
            };
          }
        }
      }
    }
  }

  // 2. Check expected Scout MCP tool calls.
  let mismatchedExpectedTool: { tool: string; details: string[] } | null = null;
  for (const call of observedCalls) {
    if (call.source !== "mcp") continue;
    const { tool } = normalizeScoutToolName(call.rawTool ?? call.tool);
    if (!scenario.expectedMcpTools.includes(tool)) continue;

    const match = scenario.matchMcpArgs(tool, call.arguments ?? {});
    if (match.matched) {
      return {
        scenarioId: scenario.id,
        status: "pass",
        via: "mcp",
        chosenTool: tool,
        matchedArgs: true,
        antiPatternHit: null,
        notes: match.details,
        observedCount: observedCalls.length,
      };
    }
    mismatchedExpectedTool = { tool, details: match.details };
  }

  // 3. Check expected Scout CLI commands.
  for (const call of observedCalls) {
    if (call.source !== "cli" || !call.command) continue;
    if (isHelpOnlyScoutCommand(call.command)) {
      notes.push(`Ignored help-only command: ${call.command}`);
      continue;
    }
    for (const pattern of scenario.expectedCliPatterns) {
      if (pattern.test(call.command)) {
        return {
          scenarioId: scenario.id,
          status: "pass",
          via: "cli",
          chosenTool: "scout-cli",
          matchedArgs: true,
          antiPatternHit: null,
          notes: [`Matched Scout CLI command: ${call.command}`],
          observedCount: observedCalls.length,
        };
      }
    }
  }

  // 4. Otherwise, record wrong_tool with diagnostic notes.
  if (mismatchedExpectedTool) {
    return {
      scenarioId: scenario.id,
      status: "wrong_tool",
      via: "mcp",
      chosenTool: mismatchedExpectedTool.tool,
      matchedArgs: false,
      antiPatternHit: null,
      notes: [...notes, ...mismatchedExpectedTool.details],
      observedCount: observedCalls.length,
    };
  }

  const lastCall = observedCalls[observedCalls.length - 1]!;
  const chosenTool = lastCall.source === "mcp"
    ? normalizeScoutToolName(lastCall.rawTool ?? lastCall.tool).tool
    : lastCall.tool || "shell";
  const seenTools = observedCalls.map((call) =>
    call.source === "mcp"
      ? `mcp:${normalizeScoutToolName(call.rawTool ?? call.tool).tool}`
      : `cli:${call.command ?? call.tool}`,
  );
  notes.push(`Expected one of [${scenario.expectedMcpTools.join(", ")}] or Scout CLI; observed: ${seenTools.join(", ")}`);

  return {
    scenarioId: scenario.id,
    status: "wrong_tool",
    via: lastCall.source,
    chosenTool,
    matchedArgs: false,
    antiPatternHit: null,
    notes,
    observedCount: observedCalls.length,
  };
}
