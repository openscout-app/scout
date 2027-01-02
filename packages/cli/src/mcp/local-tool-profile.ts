import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
  SCOUT_MCP_LOCAL_LEAN_TOOLS,
} from "@openscout/protocol";
import { ScoutCliError } from "../lib/shared/errors.ts";

/**
 * Canonical read-only metadata grant keys for `query` (and zero-arg brief).
 * Order is fixed so generated tool descriptions and API surfaces stay byte-stable.
 */
export const SCOUT_QUERY_GRANTS = [
  "whoami",
  "agents",
  "sessions",
  "flights",
  "providers",
  "address",
] as const;

export type ScoutQueryGrant = (typeof SCOUT_QUERY_GRANTS)[number];

const SCOUT_QUERY_GRANT_TOOL_MAP: Record<Exclude<ScoutQueryGrant, "address">, string> = {
  whoami: "whoami",
  agents: "agent_search",
  sessions: "session_radar",
  flights: "flight_get",
  providers: "providers",
};

export function deriveScoutQueryGrantsFromToolFilter(
  toolFilter: (tool: string) => boolean,
): (grant: ScoutQueryGrant) => boolean {
  return (grant) => {
    if (grant === "address") return true;
    return toolFilter(SCOUT_QUERY_GRANT_TOOL_MAP[grant]);
  };
}

/**
 * Deterministic, byte-stable description for `query` derived strictly from
 * the active profile's read-only grant set, with a grant-accurate `Promise.all`
 * example and zero-arg brief guidance.
 */
export function buildScoutQueryDescription(
  queryGrants: (grant: ScoutQueryGrant) => boolean,
): string {
  const enabled = SCOUT_QUERY_GRANTS.filter((grant) => queryGrants(grant));
  const capabilities: string[] = [];
  if (queryGrants("whoami")) capabilities.push("whoami");
  if (queryGrants("agents")) capabilities.push("agents");
  if (queryGrants("sessions")) capabilities.push("local sessions");
  if (queryGrants("flights")) capabilities.push("caller-owned flights");
  if (queryGrants("providers")) capabilities.push("pure provider headroom");
  if (queryGrants("address")) capabilities.push("local A2A addresses & dry-run diffs");

  const scopeText = capabilities.length > 0 ? capabilities.join(", ") : "local Scout metadata";
  let example: string;
  if (queryGrants("agents") && queryGrants("sessions")) {
    example = "const [a, s] = await Promise.all([scout.agents({ limit: 5 }), scout.sessions({ activeOnly: true, limit: 5 })]); return { a: a.candidates, s: s.sessions };";
  } else if (queryGrants("agents") && queryGrants("whoami")) {
    example = "const [me, a] = await Promise.all([scout.whoami(), scout.agents({ limit: 5 })]); return { me, agents: a.candidates };";
  } else if (queryGrants("agents")) {
    example = "return (await scout.agents({ limit: 5 })).candidates;";
  } else if (queryGrants("sessions")) {
    example = "return (await scout.sessions({ activeOnly: true, limit: 5 })).sessions;";
  } else if (queryGrants("flights")) {
    example = "return (await scout.flights({ limit: 5 })).flights;";
  } else if (queryGrants("providers")) {
    example = "return await scout.providers.snapshot();";
  } else if (queryGrants("whoami")) {
    example = "return await scout.whoami();";
  } else if (queryGrants("address")) {
    example = "return await scout.address.list();";
  } else {
    example = "return null;";
  }

  return [
    `Read-only local Scout brief & QuickJS query sandbox (${scopeText}; grants: ${enabled.join(",")}).`,
    "Call with `{}` (zero args) for a fast budgeted local brief without writing JS.",
    "Pass `code` to join/shape in one call, or `describe` for TypeScript declarations (never both).",
    `Example: \`${example}\``,
  ].join(" ");
}

// Every generally available non-default tool belongs to exactly one group.
// invocations_ask is a deprecated compatibility exception, not a domain tool.
export const LOCAL_MCP_TOOL_GROUPS = {
  routing: ["where", "check", "route_context"],
  aliases: ["alias_list", "alias_resolve", "alias_set", "alias_repoint", "alias_unset"],
  sessions: ["agent_start", "card_create", "session_inventory",
    "session_search", "session_names", "session_rename", "tail_events"],
  mailbox: ["session_attach", "session_get", "session_poll", "session_ack"],
  chat: ["chat_status", "chat_catch_up", "chat_ack", "chat_post", "chat_react"],
  terminals: ["herdr_workspaces", "rex_start_agent", "rex_status", "session_send"],
  git: ["worktree_changes", "diff_read"],
  memory: ["memory_radar", "memory_search", "memory_get", "memory_policy", "memory_history", "memory_put", "memory_supersede", "memory_forget"],
  work: ["skill_list", "skill_run", "flight_cancel", "work_read", "label_brief", "label_feed", "label_cancel", "work_update", "work_retry", "work_move",
    "work_review", "work_lifecycle", "derived_read", "derived_write", "derived_pending"],
  // Scout's own board mutations: reading the board (`board_read`, `view`) is in the default spine.
  tasks: ["board_plan", "task_claim", "task_checkpoint", "task_renew", "task_release"],
  integrations: ["integration_setup", "integration_get", "integration_verify", "integration_manifest",
    "integration_start", "integration_pause", "integration_disconnect", "integration_resume",
    "vercel_board_plan", "vercel_board_dispatcher"],
  operator: ["post"],
  // The Vercel Board integration's viewer (`packages/board-app`). Not Scout's board.
  board: [
    "show_board_inline", "view_board", "vb_feed", "vb_thread", "vb_post", "vb_react", "vb_watch",
    "vb_task_list", "vb_task_create", "vb_task_claim", "vb_task_renew", "vb_task_release", "vb_task_block",
    "vb_task_unblock", "vb_task_complete", "vb_task_fail", "vb_task_cancel", "vb_task_needs",
    "vb_task_reopen", "vb_task_claims",
  ],
  // Opt-in read-only JavaScript metadata query sandbox (`query`).
  query: ["query"],
  // Core viewer tools (`view`, `artifact_view`) are now in the default spine; kept for profile compatibility.
  apps: [],
} as const;

// App-only supporting tools required by optional groups whose model-facing
// tools open an inline Scout MCP App. Kept separate from LOCAL_MCP_TOOL_GROUPS
// so default/group/full partitioning stays duplicate-free (default and
// coordination already include all SCOUT_MCP_APP_BACKING_TOOLS).
const LOCAL_MCP_GROUP_APP_BACKING_TOOLS: Partial<
  Record<keyof typeof LOCAL_MCP_TOOL_GROUPS, readonly string[]>
> = {
  work: ["scout_work_snapshot"],
  tasks: ["scout_board_snapshot", "scout_flight_tail", "scout_handoff_snapshot", "scout_handoff_act"],
};

export type LocalMcpProfile = {
  name: string;
  includes: (tool: string) => boolean;
  queryGrants: (grant: ScoutQueryGrant) => boolean;
};

/**
 * Minimal coordination profile derived from protocol (`SCOUT_MCP_LOCAL_LEAN_TOOLS`).
 * Collapses local read-only metadata into `query` (zero-arg brief + JS joins)
 * while composing cleanly with `computer` or optional groups.
 */
export const LEAN_PROFILE_TOOLS: readonly string[] = [...SCOUT_MCP_LOCAL_LEAN_TOOLS];
export const LEAN_PROFILE_QUERY_GRANTS: readonly ScoutQueryGrant[] = [...SCOUT_QUERY_GRANTS];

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

/** An offer sends another agent a message, which the directory package never does. */
const HANDOFF_TOOLS: readonly string[] = ["task_handoff", "scout_handoff_snapshot", "scout_handoff_act"];

/** Directory reviewers get the same views and lease tools without routing or a JS sandbox. */
export function codexProfile(directory = false): LocalMcpProfile {
  const names = new Set<string>([
    ...(directory ? [] : LEAN_PROFILE_TOOLS),
    "view", "scout_view_snapshot", "scout_events_wait", "board_read", "decision_read", "scout_decisions_snapshot",
    "session_radar", "session_peek", "show", "scout_radar_snapshot", "scout_session_peek",
    ...LOCAL_MCP_TOOL_GROUPS.tasks, "scout_board_snapshot", "checkpoint_review", ...HANDOFF_TOOLS,
  ]);
  if (directory) {
    for (const tool of [...HANDOFF_TOOLS, "view", "scout_view_snapshot", "scout_events_wait", "decision_read", "scout_decisions_snapshot"]) {
      names.delete(tool);
    }
  }
  const includes = (tool: string) => names.has(tool);
  return {
    name: "codex",
    includes,
    queryGrants: directory ? () => false : grant => LEAN_PROFILE_QUERY_GRANTS.includes(grant),
  };
}

export function resolveLocalMcpProfile(value = "default"): LocalMcpProfile {
  const rawParts = value.split(",").map(part => part.trim());
  if (rawParts.some(part => part.length === 0)) {
    throw new ScoutCliError(`Invalid MCP profile "${value}". Profile tokens must be non-empty.`);
  }
  const tokens = new Set(rawParts);

  if (tokens.has("codex")) {
    if (tokens.size !== 1) throw new ScoutCliError("Use the codex profile on its own.");
    return codexProfile();
  }

  if (tokens.has("full")) {
    if (tokens.size !== 1) throw new ScoutCliError(`Invalid MCP profile "${value}". Use full on its own.`);
    return {
      name: "full",
      includes: () => true,
      queryGrants: () => true,
    };
  }

  const hasDefault = tokens.has("default");
  const hasCoordination = tokens.has("coordination");
  const hasLean = tokens.has("lean");
  const hasComputer = tokens.has("computer");
  if (hasDefault && hasCoordination) {
    throw new ScoutCliError(`Invalid MCP profile "${value}". Cannot combine default and coordination.`);
  }
  if (hasLean && (hasDefault || hasCoordination)) {
    throw new ScoutCliError(`Invalid MCP profile "${value}". Cannot combine lean with default or coordination.`);
  }

  tokens.delete("default");
  tokens.delete("coordination");
  tokens.delete("lean");
  tokens.delete("computer");

  const optionalGroups = [...tokens].sort();
  for (const name of optionalGroups) {
    if (!Object.hasOwn(LOCAL_MCP_TOOL_GROUPS, name)) {
      throw new ScoutCliError(
        `Invalid MCP profile "${value}". Use default, coordination, lean, computer, codex or full on its own, or comma-separated groups: ${Object.keys(LOCAL_MCP_TOOL_GROUPS).join(", ")}.`,
      );
    }
  }

  const tools = new Set<string>();
  let canonicalPrefix: string[];
  if (hasLean) {
    for (const tool of LEAN_PROFILE_TOOLS) tools.add(tool);
    if (hasComputer) {
      for (const tool of COMPUTER_PROFILE_TOOLS) tools.add(tool);
      canonicalPrefix = ["lean", "computer"];
    } else {
      canonicalPrefix = ["lean"];
    }
  } else if (hasCoordination) {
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
    const groupKey = name as keyof typeof LOCAL_MCP_TOOL_GROUPS;
    for (const tool of LOCAL_MCP_TOOL_GROUPS[groupKey]) tools.add(tool);
    for (const backingTool of LOCAL_MCP_GROUP_APP_BACKING_TOOLS[groupKey] ?? []) tools.add(backingTool);
  }

  // Keep the core viewer reads available when optional groups are added to a minimal base (`lean`, `computer`).
  if (tokens.has("tasks")) {
    tools.add("board_read");
    tools.add("task_handoff");
  }
  if (tokens.has("operator")) tools.add("decision_read");
  if (tokens.has("apps")) {
    tools.add("view");
    tools.add("artifact_view");
    tools.add("scout_view_snapshot");
    tools.add("scout_events_wait");
  }
  if (tokens.has("apps") || tokens.has("tasks")) tools.add("checkpoint_review");
  const includes = (tool: string) => tools.has(tool);
  const leanGrantSet = hasLean ? new Set<ScoutQueryGrant>(LEAN_PROFILE_QUERY_GRANTS) : null;
  const fallbackGrants = deriveScoutQueryGrantsFromToolFilter(includes);
  const queryGrants = (grant: ScoutQueryGrant) => (leanGrantSet ? leanGrantSet.has(grant) : fallbackGrants(grant));

  const name = [...canonicalPrefix, ...optionalGroups].join(",") || "default";
  return { name, includes, queryGrants };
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
  memory: "Catch up on, search, store, supersede, and forget scoped memory",
  work: "Skills, work runs, labels, retries, reviews, and derived views",
  tasks: "Plan swarms, and claim, checkpoint, renew, release and hand over Scout board tasks",
  integrations: "Connect and manage Slack, Vercel Board, and external bridges",
  operator: "Post feed updates (decision_read is in the default spine)",
  board: "Vercel Board interactive MCP App viewer tools",
  query: "Read-only JavaScript metadata query sandbox (query)",
  apps: "Core Scout viewer tools (now included in the default spine)",
};

export type LocalMcpTransport = "stdio" | "shared";

export interface LocalMcpProfileDescription {
  profile: string;
  source: "flag" | "env" | "default";
  transport: LocalMcpTransport;
  toolCount: number;
  tools: string[];
  baseProfiles: Array<{
    name: "default" | "coordination" | "lean" | "codex" | "computer" | "full";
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
    ...LEAN_PROFILE_TOOLS,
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

  const countFor = (baseName: "default" | "coordination" | "lean" | "codex" | "computer" | "full") => {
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
        name: "lean",
        summary: `Minimal ${LEAN_PROFILE_TOOLS.length}-tool coordination profile (${LEAN_PROFILE_TOOLS.join(", ")})`,
        toolCount: countFor("lean"),
      },
      {
        name: "codex",
        summary: "Lean coordination and queries plus Board, Radar, Peek and inline Canvas review",
        toolCount: countFor("codex"),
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
