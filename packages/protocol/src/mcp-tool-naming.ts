/**
 * The naming canon for the `scout` MCP server's model-facing tools.
 *
 * - No model-facing tool starts with `scout_`.
 * - A one-word tool name is one of the blessed bare verbs, each matching a
 *   `scout` CLI verb. Every other tool is `<domain>_<action>`, with a singular
 *   domain noun (`agent_search`, `session_radar`, `flight_get`).
 * - `scua_*` stays the Computer Use namespace.
 * - App-only tools (`_meta.ui.visibility: ["app"]`, see
 *   `SCOUT_MCP_APP_BACKING_TOOLS`) are not model-facing. Built MCP App bundles
 *   call them by their wire names, so those names do not change.
 *
 * Older names keep working: `tools/call` resolves a legacy name through
 * `SCOUT_MCP_TOOL_ALIASES` to its canonical tool, and `tools/list` advertises
 * only canonical names. An alias never reaches a tool the active profile
 * leaves out. `mcp-tool-naming.test.ts` enforces the canon.
 */

/** One-word tool names allowed on the `scout` MCP server. */
export const SCOUT_MCP_BLESSED_BARE_VERBS = [
  "ask",
  "reply",
  "wait",
  "show",
  "view",
  "execute",
  "query",
  "search",
  "announce",
  "notify",
  "whoami",
  "providers",
  "where",
  "check",
  "post",
] as const;

/**
 * Legacy tool name -> canonical tool name. Silent: these names are accepted by
 * `tools/call` but never listed.
 */
export const SCOUT_MCP_TOOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  scout_query: "query",
  invocations_wait: "wait",
  invocations_get: "flight_get",
  agents_search: "agent_search",
  agents_resolve: "agent_resolve",
  agents_start: "agent_start",
  hosts_list: "host_list",
  messages_inbox: "message_inbox",
  messages_channel: "message_channel",
  attachments_read: "attachment_read",
  rooms_convene: "room_convene",
  rooms_convene_status: "room_convene_status",
  rooms_read: "room_read",
  rooms_say: "room_say",
  sessions_radar: "session_radar",
  sessions_inventory: "session_inventory",
  sessions_search: "session_search",
  sessions_names: "session_names",
  sessions_rename: "session_rename",
  sessions_attach: "session_attach",
  sessions_get: "session_get",
  sessions_poll: "session_poll",
  sessions_ack: "session_ack",
  connections_status: "connection_status",
  aliases_list: "alias_list",
  aliases_resolve: "alias_resolve",
  aliases_set: "alias_set",
  aliases_repoint: "alias_repoint",
  aliases_unset: "alias_unset",
  skills_list: "skill_list",
  skills_run: "skill_run",
  labels_brief: "label_brief",
  labels_feed: "label_feed",
  labels_cancel: "label_cancel",
  integrations_setup: "integration_setup",
  integrations_get: "integration_get",
  integrations_verify: "integration_verify",
  integrations_manifest: "integration_manifest",
  integrations_start: "integration_start",
  integrations_pause: "integration_pause",
  integrations_disconnect: "integration_disconnect",
  integrations_resume: "integration_resume",
  worktrees_changes: "worktree_changes",
  scout_board_read: "board_read",
  scout_board_plan: "board_plan",
  scout_task_claim: "task_claim",
  scout_task_checkpoint: "task_checkpoint",
  scout_task_renew: "task_renew",
  scout_task_release: "task_release",
  scout_artifacts: "artifact_view",
  scout_checkpoint_review: "checkpoint_review",
});

/**
 * Legacy tool names on the `scout-channel` MCP server. Its canonical tools are
 * `reply` and `send`.
 */
export const SCOUT_CHANNEL_MCP_TOOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  scout_reply: "reply",
  scout_send: "send",
});

/**
 * The canonical name for a tool: the alias target for a legacy name, and the
 * name itself otherwise. Does not check that the tool exists.
 */
export function resolveCanonicalMcpToolName(
  name: string,
  aliases: Readonly<Record<string, string>> = SCOUT_MCP_TOOL_ALIASES,
): string {
  return Object.hasOwn(aliases, name) ? aliases[name]! : name;
}

function pluralsOf(noun: string): string[] {
  const forms = [`${noun}s`, `${noun}es`];
  if (noun.endsWith("y")) forms.push(`${noun.slice(0, -1)}ies`);
  return forms;
}

/**
 * Canon violations in a set of model-facing tool names, as readable lines.
 * Empty when the names follow the canon. Leave app-only tools out of `names`.
 */
export function findMcpToolNamingViolations(
  names: Iterable<string>,
  options: { bareVerbs?: readonly string[] } = {},
): string[] {
  const bareVerbs = new Set<string>(options.bareVerbs ?? SCOUT_MCP_BLESSED_BARE_VERBS);
  const all = [...new Set(names)].sort();
  const violations: string[] = [];
  const domains = new Set<string>();
  for (const name of all) {
    if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name)) violations.push(`${name}: not lower snake case`);
    if (name.startsWith("scout_")) violations.push(`${name}: model-facing tools do not start with scout_`);
    const [domain, ...rest] = name.split("_");
    if (rest.length === 0) {
      if (!bareVerbs.has(name)) violations.push(`${name}: one-word tools must be a blessed bare verb`);
    } else {
      domains.add(domain!);
    }
  }
  for (const domain of [...domains].sort()) {
    for (const plural of pluralsOf(domain)) {
      if (domains.has(plural)) violations.push(`${domain}_* and ${plural}_*: one singular domain prefix per domain`);
    }
  }
  return violations;
}

/**
 * Problems in an alias table against the canonical tool names, as readable
 * lines: a target that is not a tool, an alias that is also a canonical name,
 * or a chain or cycle of aliases.
 */
export function findMcpToolAliasViolations(
  canonicalNames: Iterable<string>,
  aliases: Readonly<Record<string, string>> = SCOUT_MCP_TOOL_ALIASES,
): string[] {
  const canonical = new Set(canonicalNames);
  const violations: string[] = [];
  for (const [legacy, target] of Object.entries(aliases)) {
    if (legacy === target) violations.push(`${legacy}: aliases itself`);
    if (canonical.has(legacy)) violations.push(`${legacy}: alias collides with a canonical tool`);
    if (Object.hasOwn(aliases, target)) violations.push(`${legacy} -> ${target}: alias targets another alias (chain or cycle)`);
    if (!canonical.has(target)) violations.push(`${legacy} -> ${target}: alias target is not a canonical tool`);
  }
  return violations;
}

/** Legacy names that resolve to `canonical`. */
export function listMcpToolAliasesFor(
  canonical: string,
  aliases: Readonly<Record<string, string>> = SCOUT_MCP_TOOL_ALIASES,
): string[] {
  return Object.entries(aliases).filter(([, target]) => target === canonical).map(([legacy]) => legacy);
}
