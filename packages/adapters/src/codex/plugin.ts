// @openscout/adapters — Harness #2 (Codex) RuntimePlugin.
// Wires CodexProvider + AgentSessionTransport(createCodexAdapter) over real Codex app-server.

import { createCodexAdapter, type AdapterFactory } from "@openscout/agent-sessions";
import type { RegistryRegistrar, RuntimePlugin } from "@openscout/core";
import { AgentSessionTransport } from "../bridge/agent-session-transport.js";
import { CodexProvider, type CodexProviderOptions } from "./provider.js";

export interface CodexPluginOptions {
  readonly provider?: Omit<CodexProviderOptions, "isOwnedPid">;
  readonly factory?: AdapterFactory;
  readonly skipBinaryCheck?: boolean;
}

export function codexPlugin(options: CodexPluginOptions = {}): RuntimePlugin {
  const transport = new AgentSessionTransport({
    id: "codex-app-server",
    harness: "codex",
    priority: 10,
    capabilities: {
      canResume: true,
      canSpawn: true,
      canFork: false,
      canSteer: true,
      canQueue: false,
      canDraft: false,
      canAnswer: true,
      canInterrupt: true,
      canClose: true,
    },
    factory: options.factory ?? createCodexAdapter,
    binaryCheck: options.skipBinaryCheck
      ? undefined
      : {
          command: "codex",
          envOverrides: ["OPENSCOUT_CODEX_BIN", "SCOUT_CODEX_BIN", "CODEX_BIN"],
        },
    buildAdapterConfig(input) {
      const opts: Record<string, unknown> = {};
      if (input.runtime.systemPrompt) opts.systemPrompt = input.runtime.systemPrompt;

      const launchArgs: string[] = [];
      if (input.runtime.model) {
        launchArgs.push("-m", input.runtime.model);
      }
      if (input.runtime.reasoningEffort && input.runtime.reasoningEffort !== "none") {
        launchArgs.push("-c", `model_reasoning_effort="${input.runtime.reasoningEffort}"`);
      }
      if (launchArgs.length > 0) {
        opts.launchArgs = launchArgs;
      }

      if (input.mode !== "new" && input.mode !== "fork" && input.identity.nativeId) {
        opts.threadId = input.identity.nativeId;
        opts.requireExistingThread = true;
      }

      if (input.constraints.sandbox) {
        opts.sandbox = input.constraints.sandbox;
      }
      if (input.constraints.autoApproveTools === true) {
        opts.approvalPolicy = "never";
      } else if (input.constraints.autoApproveTools === false) {
        opts.approvalPolicy = "on-request";
      }

      return {
        sessionId: input.session.id,
        name: (input.session.metadata.agentName as string | undefined) ?? input.session.id,
        cwd: input.session.projectDir,
        env: input.constraints.env ? { ...input.constraints.env } : undefined,
        options: opts,
      };
    },
  });

  const provider = new CodexProvider({
    ...options.provider,
    isOwnedPid: (pid) => transport.isOwnedPid(pid),
  });

  return {
    id: "openscout.codex",
    register(registry: RegistryRegistrar): void {
      registry.registerProvider(provider);
      registry.registerAdapter(transport);
    },
    async shutdown(): Promise<void> {
      await transport.shutdown();
    },
  };
}
