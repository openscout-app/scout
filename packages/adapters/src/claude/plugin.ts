// @openscout/adapters — Harness #1 (Claude Code) RuntimePlugin.
// Wires ClaudeProvider + AgentSessionTransport(createClaudeCodeAdapter) + ClaudeChannelAdapter.

import { randomUUID } from "node:crypto";
import { createClaudeCodeAdapter, type AdapterFactory } from "@openscout/agent-sessions";
import type { RegistryRegistrar, RuntimePlugin } from "@openscout/core";
import { AgentSessionTransport } from "../bridge/agent-session-transport.js";
import { ClaudeChannelAdapter, type ClaudeChannelAdapterOptions } from "./channel-adapter.js";
import { ClaudeProvider, type ClaudeProviderOptions } from "./provider.js";

export interface ClaudePluginOptions {
  readonly provider?: Omit<ClaudeProviderOptions, "isOwnedPid">;
  readonly channel?: ClaudeChannelAdapterOptions;
  readonly factory?: AdapterFactory;
  readonly skipBinaryCheck?: boolean;
}

export function claudePlugin(options: ClaudePluginOptions = {}): RuntimePlugin {
  const transport = new AgentSessionTransport({
    id: "claude-stream",
    harness: "claude",
    priority: 10,
    capabilities: {
      canResume: true,
      canSpawn: true,
      canFork: true,
      canSteer: false,
      canQueue: false,
      canDraft: false,
      canAnswer: true,
      canInterrupt: true,
      canClose: true,
    },
    factory: options.factory ?? createClaudeCodeAdapter,
    binaryCheck: options.skipBinaryCheck
      ? undefined
      : {
          command: "claude",
          envOverrides: ["OPENSCOUT_CLAUDE_BIN", "SCOUT_CLAUDE_BIN", "CLAUDE_BIN"],
        },
    buildAdapterConfig(input) {
      const opts: Record<string, unknown> = {};
      if (input.runtime.model) opts.model = input.runtime.model;
      if (input.runtime.systemPrompt) opts.systemPrompt = input.runtime.systemPrompt;
      if (input.runtime.reasoningEffort) opts.reasoningEffort = input.runtime.reasoningEffort;

      const resumeId = input.identity.nativeId;
      if (input.mode === "fork" && resumeId) {
        opts.resume = resumeId;
        opts.forkSession = true;
      } else if (input.mode !== "new" && resumeId) {
        opts.resume = resumeId;
      } else {
        // Pre-generate UUID so Scout knows the nativeId before turn 1 finishes.
        opts.claudeSessionId = randomUUID();
      }

      if (input.constraints.sandbox === "read-only") {
        opts.tools = "Read,Grep,Glob";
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

  const provider = new ClaudeProvider({
    ...options.provider,
    isOwnedPid: (pid) => transport.isOwnedPid(pid),
  });

  const channel = new ClaudeChannelAdapter(options.channel);

  return {
    id: "openscout.claude",
    register(registry: RegistryRegistrar): void {
      registry.registerProvider(provider);
      registry.registerAdapter(transport);
      registry.registerAdapter(channel);
    },
    async shutdown(): Promise<void> {
      await transport.shutdown();
    },
  };
}
