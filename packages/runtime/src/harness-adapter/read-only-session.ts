/** How each harness starts a session that can read the project and do nothing else. */

import { isolatedCodexPermissionMetadata } from "../permission-policy.js";

/** Claude tools that read files and nothing else. No Bash: an allowed command could still write. */
const CLAUDE_READ_ONLY_TOOLS = "Read,Grep,Glob";

export interface ReadOnlySessionLaunch {
  transport: string;
  launchArgs: string[];
  /** Fields the launch reads from the session's endpoint. */
  permissions: Record<string, unknown>;
}

const LAUNCHES: Readonly<Record<string, () => ReadOnlySessionLaunch>> = {
  codex: () => ({
    transport: "codex_app_server",
    launchArgs: [],
    // Nobody is there to approve, so the sandbox's answer is final.
    permissions: { ...isolatedCodexPermissionMetadata("codex", null, "observe"), approvalPolicy: "never", noMcp: true },
  }),
  claude: () => ({
    transport: "claude_stream_json",
    launchArgs: [
      "--tools", CLAUDE_READ_ONLY_TOOLS, "--allowedTools", CLAUDE_READ_ONLY_TOOLS,
      "--permission-mode", "dontAsk", "--strict-mcp-config",
    ],
    permissions: { permissionProfile: "observe", permissionEnforcement: "native" },
  }),
};

/** Harnesses whose sessions Scout can start with no way to write or to call Scout. */
export const READ_ONLY_SESSION_HARNESSES: readonly string[] = Object.keys(LAUNCHES);

/**
 * How to start a session with no edits, no commands that write and no MCP
 * servers, and so no way to call Scout. Refuses a harness or a transport that
 * cannot enforce it.
 */
export function readOnlySessionLaunch(harness: string, transport?: string): ReadOnlySessionLaunch {
  const launch = Object.hasOwn(LAUNCHES, harness) ? LAUNCHES[harness]!() : null;
  if (!launch || (transport !== undefined && transport !== launch.transport)) {
    throw new Error(`Scout cannot start ${harness}${transport ? ` over ${transport}` : ""} read-only.`);
  }
  return launch;
}
