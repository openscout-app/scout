// App-only (`visibility: ["app"]`) backend tools invoked by Scout's SEP-1865
// inline MCP App iframes (`ui://scout/*`). MCP Apps hosts hide them from the
// model's tool list, so shipping them in the default local profile keeps every
// inline card live across all harnesses without adding model-context overhead.
export const SCOUT_MCP_APP_BACKING_TOOLS = [
  "scout_flight_tail",
  "scout_flight_cancel",
  "scout_artifact_preview",
  "scout_work_snapshot",
  "scout_work_open",
  "scout_permission_review",
  "scout_radar_snapshot",
  "scout_session_peek",
  "scout_rooms_snapshot",
  "scout_rooms_reply",
  "scout_viewport_snapshot",
  "scout_viewport_control",
  "scout_decisions_snapshot",
  "scout_board_snapshot",
  "scout_handoff_snapshot",
  "scout_handoff_act",
  "scout_view_snapshot",
  "scout_events_wait",
] as const;

// Coordination, messaging, rooms, sessions, providers, and hub tools for local
// coding sessions (excludes `scua_*` desktop/browser computer-use tools).
export const SCOUT_MCP_LOCAL_COORDINATION_TOOLS = [
  "whoami", "feedback_send", "search", "host_list", "agent_search", "agent_resolve",
  "ask", "work_start", "reply", "current_reply_context", "flight_get", "wait", "execute",
  "view", "board_read", "decision_read", "artifact_view",
  "message_inbox", "message_channel", "broker_feed", "attachment_read", "show", "checkpoint_review", "task_handoff", "announce", "notify",
  "room_convene", "room_convene_status", "room_read", "room_say",
  "session_attach_current", "session_radar", "session_peek",
  "providers",
  "connection_status",
  "hub_status", "hub_hooks_preview", "hub_propose_change",
] as const;

// Local desktop, browser, layer, and window-management (`scua_*`) tools.
export const SCOUT_MCP_LOCAL_COMPUTER_TOOLS = [
  "scua_browser_status", "scua_browser_profiles", "scua_browser_open", "scua_browser_snapshot",
  "scua_browser_click", "scua_browser_fill", "scua_browser_resize", "scua_browser_screenshot",
  "scua_browser_tabs", "scua_browser_close",
  "scua_status",
  "scua_drive_begin", "scua_drive_wait", "scua_drive_release",
  "scua_drive_status", "scua_drive_note",
  "scua_layer_open", "scua_layer_close",
  "scua_layer_status", "scua_layer_snapshot",
  "scua_layer_pip", "scua_layer_place", "scua_layer_share", "scua_layer_record",
  "scua_windows", "scua_screenshot",
  "scua_focus", "scua_inspect", "scua_act",
  "scua_wm_windows", "scua_wm_place", "scua_wm_stage", "scua_wm_distribute", "scua_wm_undo",
] as const;

// Minimal 6-tool coordination profile: 4 action verbs, the generic action verb
// (`execute`, whose operations grow without new tools) and the read-only
// query/brief surface (`query`). Composes with `computer` or optional groups.
export const SCOUT_MCP_LOCAL_LEAN_TOOLS = [
  "ask",
  "reply",
  "wait",
  "show",
  "execute",
  "query",
] as const;

// The tools in every local coding session. The CLI registers these names and
// the runtime uses them for Claude's launch allowlist. Not the hosted mcp:core tier.
export const SCOUT_MCP_LOCAL_DEFAULT_TOOLS = [
  ...SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  ...SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  ...SCOUT_MCP_APP_BACKING_TOOLS,
] as const;

// Model-facing tools served only through an optional local profile group
// (`--profile default,git,work` and so on). The CLI's group table must list
// exactly these, plus the Vercel Board viewer tools that `@openscout/board-app`
// names for itself.
export const SCOUT_MCP_LOCAL_OPTIONAL_TOOLS = [
  "where", "check", "route_context",
  "alias_list", "alias_resolve", "alias_set", "alias_repoint", "alias_unset",
  "agent_start", "card_create", "session_inventory", "session_search", "session_names", "session_rename", "tail_events",
  "session_attach", "session_get", "session_poll", "session_ack",
  "chat_status", "chat_catch_up", "chat_ack", "chat_post", "chat_react",
  "herdr_workspaces", "rex_start_agent", "rex_status", "session_send",
  "worktree_changes", "diff_read",
  "memory_radar", "memory_search", "memory_get", "memory_policy", "memory_history", "memory_put", "memory_supersede", "memory_forget",
  "skill_list", "skill_run", "flight_cancel", "work_read", "label_brief", "label_feed", "label_cancel",
  "work_update", "work_retry", "work_move", "work_review", "work_lifecycle",
  "derived_read", "derived_write", "derived_pending",
  "board_plan", "task_claim", "task_checkpoint", "task_renew", "task_release",
  "integration_setup", "integration_get", "integration_verify", "integration_manifest",
  "integration_start", "integration_pause", "integration_disconnect", "integration_resume",
  "vercel_board_plan", "vercel_board_dispatcher",
  "post",
  "query",
] as const;

// Every canonical model-facing tool the `scout` MCP server can list, across all
// profiles. Excludes app-only tools (SCOUT_MCP_APP_BACKING_TOOLS) and the
// Vercel Board viewer tools. `mcp-tool-naming.test.ts` holds these to the canon.
export const SCOUT_MCP_MODEL_TOOL_NAMES: readonly string[] = [...new Set<string>([
  ...SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  ...SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  ...SCOUT_MCP_LOCAL_LEAN_TOOLS,
  ...SCOUT_MCP_LOCAL_OPTIONAL_TOOLS,
])].sort();
