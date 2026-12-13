/**
 * Pure session-id extraction from coding-agent / Scout environment variables.
 * Kept in a zero-dependency module so lightweight CLI commands (such as `brief`)
 * do not pull the full runtime barrel through MCP service modules.
 */
export function resolveExplicitSessionId(env: NodeJS.ProcessEnv): string | null {
  return (
    env.OPENSCOUT_SESSION_ID?.trim()
    || env.CODEX_THREAD_ID?.trim()
    || env.OPENSCOUT_CODEX_THREAD_ID?.trim()
    || env.CLAUDE_CODE_SESSION_ID?.trim()
    || env.CLAUDE_SESSION_ID?.trim()
    || env.CLAUDE_CODE_REMOTE_SESSION_ID?.trim()
    || env.ANTIGRAVITY_CONVERSATION_ID?.trim()
    || env.SHELLEY_CONVERSATION_ID?.trim()
    || env.OPENCODE_SESSION_ID?.trim()
    || null
  );
}
