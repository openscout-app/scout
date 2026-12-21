import { buildTools as buildBoardTools } from "@openscout/board-app/tools";
import { SCOUT_MCP_LOCAL_DEFAULT_TOOLS } from "@openscout/protocol";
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
  integrations: ["integrations_setup", "integrations_get", "integrations_verify", "integrations_manifest",
    "integrations_start", "integrations_pause", "integrations_disconnect", "integrations_resume",
    "vercel_board_plan", "vercel_board_dispatcher"],
  operator: ["decision_read", "post"],
  board: buildBoardTools().map(tool => tool.name),
  apps: [
    "scout_artifacts",
  ],
} as const;

export type LocalMcpProfile = {
  name: string;
  includes: (tool: string) => boolean;
  /** Serve the three spine tools in place of the tools they wrap. */
  spine?: boolean;
};

/**
 * The spine: ask (create work), work (act on work), find (look things up).
 * Each wraps handlers that the default profile also serves; none is a new
 * record type.
 */
export const SPINE_PROFILE_TOOLS: readonly string[] = ["ask", "work", "find"];

/**
 * Computer use alone: the `scua_*` tools and nothing else. For hosts that bring
 * their own agents and threads (T3 Code, other IDEs) and only want Scout to see
 * and drive apps, browsers and windows on this Mac.
 */
export const COMPUTER_PROFILE_TOOLS: readonly string[] = SCOUT_MCP_LOCAL_DEFAULT_TOOLS.filter(tool => tool.startsWith("scua_"));

export function resolveLocalMcpProfile(value = "default"): LocalMcpProfile {
  const groups = new Set(value.split(",").map(part => part.trim()));
  if (groups.size === 1 && groups.has("full")) return { name: "full", includes: () => true };
  if (groups.has("computer")) {
    if (groups.size !== 1) throw new ScoutCliError(`Invalid MCP profile "${value}". Use computer on its own.`);
    const tools = new Set(COMPUTER_PROFILE_TOOLS);
    return { name: "computer", includes: tool => tools.has(tool) };
  }
  if (groups.has("spine")) {
    if (groups.size !== 1) throw new ScoutCliError(`Invalid MCP profile "${value}". Use spine on its own.`);
    const tools = new Set(SPINE_PROFILE_TOOLS);
    return { name: "spine", spine: true, includes: tool => tools.has(tool) };
  }
  groups.delete("default");
  const names = [...groups].sort();
  const tools = new Set<string>(SCOUT_MCP_LOCAL_DEFAULT_TOOLS);
  for (const name of names) {
    if (!Object.hasOwn(LOCAL_MCP_TOOL_GROUPS, name)) {
      throw new ScoutCliError(`Invalid MCP profile "${value}". Use default, full on its own, or comma-separated groups: ${Object.keys(LOCAL_MCP_TOOL_GROUPS).join(", ")}.`);
    }
    for (const tool of LOCAL_MCP_TOOL_GROUPS[name as keyof typeof LOCAL_MCP_TOOL_GROUPS]) tools.add(tool);
  }
  return { name: names.join(",") || "default", includes: tool => tools.has(tool) };
}

/** Leave an implicit stdio install unpinned so it can inherit its host's env. */
export function selectedLocalMcpProfile(flag: string | undefined, env: NodeJS.ProcessEnv) {
  const value = flag ?? env.OPENSCOUT_MCP_PROFILE;
  return value === undefined ? undefined : resolveLocalMcpProfile(value);
}
