import { buildTools as buildBoardTools } from "@openscout/board-app/tools";
import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
} from "@openscout/protocol";
import { ScoutCliError } from "../cli/errors.ts";

// Every generally available non-default tool belongs to exactly one group.
// invocations_ask is a deprecated compatibility exception, not a domain tool.
export const LOCAL_MCP_TOOL_GROUPS = {
  routing: ["where", "check", "route_context"],
  aliases: ["aliases_list", "aliases_resolve", "aliases_set", "aliases_repoint", "aliases_unset"],
  sessions: ["agents_start", "card_create", "sessions_inventory",
    "sessions_search", "sessions_names", "sessions_rename", "tail_events"],
  mailbox: ["sessions_attach", "sessions_get", "sessions_poll", "sessions_ack"],
  chat: ["chat_status", "chat_catch_up", "chat_ack", "chat_post", "chat_react"],
  terminals: ["herdr_workspaces", "rex_start_agent", "rex_status", "session_send"],
  git: ["worktrees_changes", "diff_read"],
  memory: ["memory_search", "memory_get", "memory_put", "memory_supersede", "memory_forget"],
  work: ["skills_list", "skills_run", "flight_cancel", "labels_brief", "labels_feed", "labels_cancel", "work_update", "work_retry", "work_move",
    "work_review", "work_lifecycle", "derived_read", "derived_write", "derived_pending"],
  // Scout's own board: what `/board` opens in the generated plugins.
  tasks: ["scout_board_read", "scout_task_claim", "scout_task_renew", "scout_task_release"],
  integrations: ["integrations_setup", "integrations_get", "integrations_verify", "integrations_manifest",
    "integrations_start", "integrations_pause", "integrations_disconnect", "integrations_resume",
    "vercel_board_plan", "vercel_board_dispatcher"],
  operator: ["decision_read", "post"],
  // The Vercel Board integration's viewer (`packages/board-app`). Not Scout's board.
  board: buildBoardTools().map(tool => tool.name),
  // Opt-in read-only JavaScript metadata query sandbox (`scout_query`).
  query: ["scout_query"],
  apps: [
    "scout_artifacts",
  ],
} as const;

export type LocalMcpProfile = { name: string; includes: (tool: string) => boolean };

/**
 * Coordination tools plus inline MCP App backing tools, without the `scua_*`
 * desktop/browser computer-use surface. Composes with `computer` or any
 * optional group (e.g. `coordination,query`, `coordination,git,work`).
 */
export const COORDINATION_PROFILE_TOOLS: readonly string[] = [
  ...SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  ...SCOUT_MCP_APP_BACKING_TOOLS,
];

/**
 * Computer use (`scua_*`) tools. On its own (`--profile computer`), serves only
 * computer-use tools for hosts such as T3 Code; also composes with `coordination`
 * or optional groups (e.g. `coordination,computer`, `computer,query`).
 */
export const COMPUTER_PROFILE_TOOLS: readonly string[] = [...SCOUT_MCP_LOCAL_COMPUTER_TOOLS];

export function resolveLocalMcpProfile(value = "default"): LocalMcpProfile {
  const rawParts = value.split(",").map(part => part.trim());
  if (rawParts.some(part => part.length === 0)) {
    throw new ScoutCliError(`Invalid MCP profile "${value}". Profile tokens must be non-empty.`);
  }
  const tokens = new Set(rawParts);

  if (tokens.has("full")) {
    if (tokens.size !== 1) throw new ScoutCliError(`Invalid MCP profile "${value}". Use full on its own.`);
    return { name: "full", includes: () => true };
  }

  const hasDefault = tokens.has("default");
  const hasCoordination = tokens.has("coordination");
  const hasComputer = tokens.has("computer");
  if (hasDefault && hasCoordination) {
    throw new ScoutCliError(`Invalid MCP profile "${value}". Cannot combine default and coordination.`);
  }

  tokens.delete("default");
  tokens.delete("coordination");
  tokens.delete("computer");

  const optionalGroups = [...tokens].sort();
  for (const name of optionalGroups) {
    if (!Object.hasOwn(LOCAL_MCP_TOOL_GROUPS, name)) {
      throw new ScoutCliError(
        `Invalid MCP profile "${value}". Use default, coordination, computer, full on its own, or comma-separated groups: ${Object.keys(LOCAL_MCP_TOOL_GROUPS).join(", ")}.`,
      );
    }
  }

  const tools = new Set<string>();
  let canonicalPrefix: string[];
  if (hasCoordination) {
    for (const tool of COORDINATION_PROFILE_TOOLS) tools.add(tool);
    if (hasComputer) {
      for (const tool of COMPUTER_PROFILE_TOOLS) tools.add(tool);
      canonicalPrefix = ["coordination", "computer"];
    } else {
      canonicalPrefix = ["coordination"];
    }
  } else if (hasComputer && !hasDefault) {
    for (const tool of COMPUTER_PROFILE_TOOLS) tools.add(tool);
    canonicalPrefix = ["computer"];
  } else {
    for (const tool of SCOUT_MCP_LOCAL_DEFAULT_TOOLS) tools.add(tool);
    canonicalPrefix = [];
  }

  for (const name of optionalGroups) {
    for (const tool of LOCAL_MCP_TOOL_GROUPS[name as keyof typeof LOCAL_MCP_TOOL_GROUPS]) tools.add(tool);
  }

  const name = [...canonicalPrefix, ...optionalGroups].join(",") || "default";
  return { name, includes: tool => tools.has(tool) };
}

/** Leave an implicit stdio install unpinned so it can inherit its host's env. */
export function selectedLocalMcpProfile(flag: string | undefined, env: NodeJS.ProcessEnv) {
  const value = flag ?? env.OPENSCOUT_MCP_PROFILE;
  return value === undefined ? undefined : resolveLocalMcpProfile(value);
}

export const LOCAL_MCP_TOOL_GROUP_DESCRIPTIONS: Record<keyof typeof LOCAL_MCP_TOOL_GROUPS, string> = {
  routing: "Resolve local projects, agents, and route context",
  aliases: "Manage broker-owned route aliases",
  sessions: "Start agents, create cards, search/rename sessions, and tail events",
  mailbox: "Attach, poll, and acknowledge session mailbox messages",
  chat: "Join and participate in Scout Chat channels",
  terminals: "Inspect Herdr/Rex terminals and send direct session input",
  git: "Read worktree changes and diffs",
  memory: "Search, store, supersede, and forget durable scoped memory",
  work: "Skills, work runs, labels, retries, reviews, and derived views",
  tasks: "Claim, renew, and release Scout board tasks",
  integrations: "Connect and manage Slack, Vercel Board, and external bridges",
  operator: "Read decision cards and post feed updates",
  board: "Vercel Board interactive MCP App viewer tools",
  query: "Read-only JavaScript metadata query sandbox (scout_query)",
  apps: "Interactive Scout artifact viewer backing tools",
};

export type LocalMcpTransport = "stdio" | "shared";

export interface LocalMcpProfileDescription {
  profile: string;
  source: "flag" | "env" | "default";
  transport: LocalMcpTransport;
  toolCount: number;
  tools: string[];
  baseProfiles: Array<{
    name: "default" | "coordination" | "computer" | "full";
    summary: string;
    toolCount: number;
  }>;
  groups: Array<{
    name: keyof typeof LOCAL_MCP_TOOL_GROUPS;
    description: string;
    included: boolean;
    availableOnTransport: boolean;
    toolCount: number;
    tools: readonly string[];
  }>;
}

const DEPRECATED_INVOCATIONS_ASK_TOOL = "invocations_ask";
const SHARED_TRANSPORT_EXCLUDED_TOOLS = new Set<string>(LOCAL_MCP_TOOL_GROUPS.board);

export function listAllLocalMcpProfileTools(
  env: NodeJS.ProcessEnv = {},
  transport: LocalMcpTransport = "stdio",
): string[] {
  const all = new Set<string>([
    ...SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
    ...COORDINATION_PROFILE_TOOLS,
    ...COMPUTER_PROFILE_TOOLS,
  ]);
  for (const tools of Object.values(LOCAL_MCP_TOOL_GROUPS)) {
    for (const tool of tools) all.add(tool);
  }
  if (env.OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK === "1") {
    all.add(DEPRECATED_INVOCATIONS_ASK_TOOL);
  }
  if (transport === "shared") {
    for (const tool of SHARED_TRANSPORT_EXCLUDED_TOOLS) all.delete(tool);
  }
  return [...all].sort();
}

export function describeLocalMcpProfile(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: { transport?: LocalMcpTransport } = {},
): LocalMcpProfileDescription {
  const transport: LocalMcpTransport = options.transport ?? "stdio";
  const source: "flag" | "env" | "default" =
    flag !== undefined ? "flag" : env.OPENSCOUT_MCP_PROFILE !== undefined ? "env" : "default";
  const resolved = resolveLocalMcpProfile(flag ?? env.OPENSCOUT_MCP_PROFILE ?? "default");
  const allTools = listAllLocalMcpProfileTools(env, transport);
  const includedTools = allTools.filter((tool) => resolved.includes(tool));
  const includedSet = new Set(includedTools);

  const groups = (Object.keys(LOCAL_MCP_TOOL_GROUPS) as Array<keyof typeof LOCAL_MCP_TOOL_GROUPS>).map((name) => {
    const tools = LOCAL_MCP_TOOL_GROUPS[name];
    const availableOnTransport = !(transport === "shared" && name === "board");
    return {
      name,
      description: LOCAL_MCP_TOOL_GROUP_DESCRIPTIONS[name],
      included: availableOnTransport && tools.every((tool) => includedSet.has(tool)),
      availableOnTransport,
      toolCount: tools.length,
      tools,
    };
  });

  const countFor = (baseName: "default" | "coordination" | "computer" | "full") => {
    const profile = resolveLocalMcpProfile(baseName);
    return allTools.filter((tool) => profile.includes(tool)).length;
  };

  return {
    profile: resolved.name,
    source,
    transport,
    toolCount: includedTools.length,
    tools: includedTools,
    baseProfiles: [
      {
        name: "default",
        summary: "Core coordination + computer-use defaults",
        toolCount: countFor("default"),
      },
      {
        name: "coordination",
        summary: "Coordination + inline app tools without scua_*",
        toolCount: countFor("coordination"),
      },
      {
        name: "computer",
        summary: "Computer-use (scua_*) tools only",
        toolCount: countFor("computer"),
      },
      {
        name: "full",
        summary: "Every coordination, computer-use, and optional domain group tool",
        toolCount: countFor("full"),
      },
    ],
    groups,
  };
}
