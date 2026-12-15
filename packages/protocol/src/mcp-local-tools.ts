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
  "scout_radar_snapshot",
  "scout_session_peek",
  "scout_rooms_snapshot",
  "scout_rooms_reply",
  "scout_viewport_snapshot",
  "scout_viewport_control",
  "scout_decisions_snapshot",
  "scout_board_snapshot",
] as const;

// Coordination, messaging, rooms, sessions, providers, and hub tools for local
// coding sessions (excludes `scua_*` desktop/browser computer-use tools).
export const SCOUT_MCP_LOCAL_COORDINATION_TOOLS = [
  "whoami", "feedback_send", "hosts_list", "agents_search", "agents_resolve",
  "ask", "work_start", "reply", "current_reply_context", "invocations_get", "invocations_wait",
  "messages_inbox", "messages_channel", "broker_feed", "attachments_read", "show", "announce",
  "rooms_convene", "rooms_convene_status", "rooms_read", "rooms_say",
  "session_attach_current", "sessions_radar", "session_peek",
  "providers",
  "connections_status",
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

// Minimal 5-tool coordination profile: 4 action verbs + 1 read-only query/brief
// surface (`scout_query`). Composes with `computer` or optional domain groups.
export const SCOUT_MCP_LOCAL_LEAN_TOOLS = [
  "ask",
  "reply",
  "invocations_wait",
  "show",
  "scout_query",
] as const;

// The tools in every local coding session. The CLI registers these names and
// the runtime uses them for Claude's launch allowlist. Not the hosted mcp:core tier.
export const SCOUT_MCP_LOCAL_DEFAULT_TOOLS = [
  ...SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  ...SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  ...SCOUT_MCP_APP_BACKING_TOOLS,
] as const;
