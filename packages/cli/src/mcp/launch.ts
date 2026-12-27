import { randomUUID } from "node:crypto";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import { scheduleDeferredModules } from "./lazy.ts";
import { resolveLocalMcpProfile, type LocalMcpProfile } from "./local-tool-profile.ts";

/**
 * Start `scout mcp` over stdio. A session that bridges to the shared server
 * never needs the tools here, so the choice comes before they load.
 */
export async function runScoutMcpServer(options: {
  profile?: LocalMcpProfile;
  defaultCurrentDirectory: string;
  explicitContextRoot?: string | null;
  directStdio?: boolean;
  forceBridge?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = options.env ?? process.env;
  if (env.CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS === "1" && env.OPENSCOUT_MCP_EVENTS !== "0") {
    const [{ eventBrokerClient, serveEventStdio }, { resolveOpenScoutStateDirectory }, { createScoutMcpServer, localEventReader }] = await Promise.all([
      import("./transport/mcp-events.ts"),
      import("@openscout/runtime/config"),
      import("./scout-mcp.ts"),
    ]);
    const sessionId = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || randomUUID();
    const reader = await localEventReader(env, options.defaultCurrentDirectory, sessionId);
    scheduleDeferredModules();
    const broker = eventBrokerClient(env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl(), resolveOpenScoutStateDirectory(env));
    // The compatibility client cannot forward asynchronous Scout replies.
    // Keep the original notification setting for the direct stdio fallback.
    if (await serveEventStdio(reader, () => createScoutMcpServer({
      ...options, env: { ...env, OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "0" },
    }), broker)) return;
  }
  const { resolveSharedMcpBridgeTarget, runStdioToSharedHttpBridge } = await import("./transport/stdio-http-bridge.ts");
  const bridgeTarget = await resolveSharedMcpBridgeTarget({
    profile: options.profile ?? resolveLocalMcpProfile(env.OPENSCOUT_MCP_PROFILE),
    env,
    cwd: options.defaultCurrentDirectory,
    explicitContextRoot: options.explicitContextRoot,
    directStdio: options.directStdio,
    forceBridge: options.forceBridge,
  });
  if (bridgeTarget) {
    await runStdioToSharedHttpBridge({
      url: bridgeTarget.url,
      healthUrl: bridgeTarget.healthUrl,
      profile: bridgeTarget.profile,
    });
    return;
  }
  const { serveScoutMcpStdio } = await import("./scout-mcp.ts");
  await serveScoutMcpStdio(options);
}
