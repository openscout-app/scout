// @openscout/adapters — Harness #5 (Pi coding agent) RuntimePlugin.
// Wraps @openscout/agent-sessions's createPiAdapter (full upstream + omp fork fidelity,
// assistantMessageEvent deltas, terminal agent_end, scrubbed Keychain env, steer/followUp/abort).

import { createPiAdapter, type AdapterFactory } from "@openscout/agent-sessions";
import type {
  HarnessIdentity,
  HarnessProvider,
  NormalizedDeliveryRequest,
  RegistryRegistrar,
  RuntimePlugin,
  Session,
} from "@openscout/core";
import { AgentSessionTransport, isExecutableAvailable } from "../bridge/agent-session-transport.js";

export class PiProvider implements HarnessProvider {
  readonly harness = "pi";

  async isInstalled(): Promise<boolean> {
    return isExecutableAvailable({
      command: "pi",
      envOverrides: ["OPENSCOUT_PI_BIN", "PI_BIN"],
    });
  }

  async identify(session: Session, _req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null> {
    if (session.harness !== "pi") return null;
    return {
      harness: "pi",
      confidence: "explicit",
      nativeId: session.nativeId,
      nativeHome: process.env.PI_CODING_AGENT_DIR ?? null,
      resumable: Boolean(session.nativeId),
      livePids: [],
      externalLivePids: [],
    };
  }
}

export interface PiPluginOptions {
  readonly factory?: AdapterFactory;
  readonly skipBinaryCheck?: boolean;
}

export function piPlugin(options: PiPluginOptions = {}): RuntimePlugin {
  const transport = new AgentSessionTransport({
    id: "pi-rpc",
    harness: "pi",
    priority: 10,
    capabilities: {
      canResume: true,
      canSpawn: true,
      canFork: false,
      canSteer: true,
      canQueue: true,
      canDraft: false,
      canAnswer: false,
      canInterrupt: true,
      canClose: true,
    },
    factory: options.factory ?? createPiAdapter,
    supportsReadOnlySandbox: false,
    binaryCheck: options.skipBinaryCheck
      ? undefined
      : {
          command: "pi",
          envOverrides: ["OPENSCOUT_PI_BIN", "PI_BIN"],
        },
    buildAdapterConfig(input) {
      const opts: Record<string, unknown> = {};
      if (input.runtime.model) opts.model = input.runtime.model;
      if (input.runtime.systemPrompt) opts.systemPrompt = input.runtime.systemPrompt;
      if (input.runtime.reasoningEffort) {
        opts.thinking = input.runtime.reasoningEffort === "none" ? "off" : input.runtime.reasoningEffort;
      }
      if (input.mode !== "new" && input.mode !== "fork" && input.identity.nativeId) {
        opts.session = input.identity.nativeId;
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

  const provider = new PiProvider();

  return {
    id: "openscout.pi",
    register(registry: RegistryRegistrar): void {
      registry.registerProvider(provider);
      registry.registerAdapter(transport);
    },
    async shutdown(): Promise<void> {
      await transport.shutdown();
    },
  };
}
