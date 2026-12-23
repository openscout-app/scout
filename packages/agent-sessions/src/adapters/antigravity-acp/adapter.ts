import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AdapterConfig } from "../../protocol/adapter.js";
import { AcpAdapter } from "../acp/adapter.js";
import { resolveAntigravityAcpLaunch } from "./app-data-dir.js";

export function createAdapter(config: AdapterConfig) {
  const options = config.options ?? {};
  const sessionHome = typeof config.env?.HOME === "string" && config.env.HOME.trim()
    ? config.env.HOME.trim()
    : homedir();
  const installed = join(homedir(), ".local", "bin", "agy");
  const explicitArgs = Array.isArray(options.args)
    ? options.args.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const launch = resolveAntigravityAcpLaunch({
    args: explicitArgs,
    sessionId: typeof options.sessionId === "string" ? options.sessionId : null,
    appDataDir: typeof options.appDataDir === "string" ? options.appDataDir : null,
    home: sessionHome,
  });
  return new AcpAdapter({
    ...config,
    options: {
      ...options,
      adapterType: "antigravity-acp",
      command: options.command ?? (existsSync(installed) ? installed : "agy"),
      args: launch.args,
      antigravityAppDataDir: launch.appDataDir,
      // Reopen a saved conversation only with session/resume. session/load
      // replays the conversation's tool calls.
      sessionMode: options.sessionMode ?? "resume",
      // Antigravity uses the interactive CLI's cached Google sign-in.
      authMethodPreference: [],
      requireAuth: false,
    },
  });
}
