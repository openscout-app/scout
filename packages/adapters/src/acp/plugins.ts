// @openscout/adapters — Harness #3 (Antigravity ACP) and ACP fleet (Kimi, Grok, OpenCode, Cursor, Devin).
// Every ACP harness wraps its battle-tested @openscout/agent-sessions factory inside ONE AgentSessionTransport
// with real binary presence checks (missing binaries fail cleanly as surface_unavailable, never crash).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createAntigravityAcpAdapter,
  createCursorAcpAdapter,
  createDevinAcpAdapter,
  createGrokAcpAdapter,
  createKimiAcpAdapter,
  createOpencodeAcpAdapter,
  type AdapterFactory,
} from "@openscout/agent-sessions";
import type {
  HarnessIdentity,
  HarnessProvider,
  NormalizedDeliveryRequest,
  RegistryRegistrar,
  RuntimePlugin,
  Session,
} from "@openscout/core";
import { AgentSessionTransport, isExecutableAvailable, type BinaryCheck } from "../bridge/agent-session-transport.js";

export interface AcpHarnessDescriptor {
  readonly harness: string;
  readonly adapterId: string;
  readonly factory: AdapterFactory;
  readonly binaryCheck: BinaryCheck;
  readonly canSteer?: boolean;
  readonly canResume?: boolean;
}

export const ACP_HARNESS_DESCRIPTORS: readonly AcpHarnessDescriptor[] = [
  {
    harness: "antigravity",
    adapterId: "antigravity-acp",
    factory: createAntigravityAcpAdapter,
    binaryCheck: { command: "agy", envOverrides: ["OPENSCOUT_AGY_BIN", "AGY_BIN"] },
    canSteer: true,
    canResume: true,
  },
  {
    harness: "kimi",
    adapterId: "kimi-acp",
    factory: createKimiAcpAdapter,
    binaryCheck: { command: "kimi", envOverrides: ["OPENSCOUT_KIMI_BIN", "KIMI_BIN"] },
    canSteer: false,
    canResume: true,
  },
  {
    harness: "grok",
    adapterId: "grok-acp",
    factory: createGrokAcpAdapter,
    binaryCheck: { command: "grok", envOverrides: ["OPENSCOUT_GROK_BIN", "GROK_BIN"] },
    canSteer: false,
    canResume: true,
  },
  {
    harness: "opencode",
    adapterId: "opencode-acp",
    factory: createOpencodeAcpAdapter,
    binaryCheck: { command: "opencode", envOverrides: ["OPENSCOUT_OPENCODE_BIN", "OPENCODE_BIN"] },
    canSteer: false,
    canResume: true,
  },
  {
    harness: "cursor",
    adapterId: "cursor-acp",
    factory: createCursorAcpAdapter,
    binaryCheck: { command: "cursor-agent", envOverrides: ["OPENSCOUT_CURSOR_BIN", "CURSOR_AGENT_BIN"] },
    canSteer: false,
    canResume: true,
  },
  {
    harness: "devin",
    adapterId: "devin-acp",
    factory: createDevinAcpAdapter,
    binaryCheck: { command: "devin", envOverrides: ["OPENSCOUT_DEVIN_BIN", "DEVIN_BIN"] },
    canSteer: false,
    canResume: true,
  },
];

export interface AcpProviderOptions {
  readonly descriptor: AcpHarnessDescriptor;
  readonly antigravityWaitingDir?: string;
}

export class AcpHarnessProvider implements HarnessProvider {
  readonly harness: string;
  private readonly descriptor: AcpHarnessDescriptor;

  constructor(options: AcpProviderOptions) {
    this.descriptor = options.descriptor;
    this.harness = options.descriptor.harness;
  }

  async isInstalled(): Promise<boolean> {
    return isExecutableAvailable(this.descriptor.binaryCheck);
  }

  async identify(session: Session, _req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null> {
    if (session.harness !== this.harness) return null;
    return {
      harness: this.harness,
      confidence: "explicit",
      nativeId: session.nativeId,
      nativeHome: null,
      resumable: Boolean(session.nativeId && (this.descriptor.canResume ?? true)),
      livePids: [],
      externalLivePids: [],
    };
  }
}

/** Dedicated Antigravity provider: disk conversation discovery + fail-closed waiting-question marker. */
export class AntigravityProvider implements HarnessProvider {
  readonly harness = "antigravity";
  private readonly waitingDir: string;

  constructor(waitingDir?: string) {
    this.waitingDir =
      waitingDir ?? join(process.env.OPENSCOUT_HOME ?? join(homedir(), ".openscout"), "antigravity-waiting");
  }

  async isInstalled(): Promise<boolean> {
    return isExecutableAvailable(ACP_HARNESS_DESCRIPTORS[0]!.binaryCheck);
  }

  async identify(session: Session, _req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null> {
    if (session.harness && session.harness !== "antigravity") return null;

    const hasDisk = Boolean(
      session.nativeId && existsSync(join(homedir(), ".gemini", "antigravity", "brain", session.nativeId)),
    );
    if (!session.harness && !hasDisk) return null;

    return {
      harness: "antigravity",
      confidence: hasDisk ? "verified" : "explicit",
      nativeId: session.nativeId,
      nativeHome: null,
      resumable: Boolean(session.nativeId),
      livePids: [],
      externalLivePids: [],
      blockedReason: session.nativeId ? this.checkWaitingMarker(session.nativeId) : undefined,
    };
  }

  private checkWaitingMarker(conversationId: string): HarnessIdentity["blockedReason"] {
    const markerPath = join(this.waitingDir, `${conversationId}.json`);
    if (!existsSync(markerPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { question?: string };
      return {
        code: "session_waiting",
        message: parsed.question
          ? `Antigravity conversation is waiting for an answer: ${parsed.question}`
          : "Antigravity conversation is waiting for an interactive answer.",
        location: `Antigravity (${conversationId.slice(0, 8)})`,
      };
    } catch {
      return {
        code: "session_waiting",
        message: "Antigravity conversation has an unreadable waiting-state marker; failing closed.",
        location: `Antigravity (${conversationId.slice(0, 8)})`,
      };
    }
  }
}

export function acpPlugin(
  descriptor: AcpHarnessDescriptor,
  options: { readonly factory?: AdapterFactory; readonly skipBinaryCheck?: boolean } = {},
): RuntimePlugin {
  const transport = new AgentSessionTransport({
    id: descriptor.adapterId,
    harness: descriptor.harness,
    priority: 10,
    capabilities: {
      canResume: descriptor.canResume ?? true,
      canSpawn: true,
      canFork: false,
      canSteer: descriptor.canSteer ?? false,
      canQueue: false,
      canDraft: false,
      canAnswer: true,
      canInterrupt: true,
      canClose: true,
    },
    factory: options.factory ?? descriptor.factory,
    supportsReadOnlySandbox: false,
    binaryCheck: options.skipBinaryCheck ? undefined : descriptor.binaryCheck,
    buildAdapterConfig(input) {
      const opts: Record<string, unknown> = {};
      if (input.runtime.model) opts.model = input.runtime.model;
      if (input.runtime.systemPrompt) opts.systemPrompt = input.runtime.systemPrompt;
      if (input.mode !== "new" && input.mode !== "fork" && input.identity.nativeId) {
        opts.sessionId = input.identity.nativeId;
        opts.sessionMode = "resume";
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

  const provider =
    descriptor.harness === "antigravity"
      ? new AntigravityProvider()
      : new AcpHarnessProvider({ descriptor });

  return {
    id: `openscout.acp.${descriptor.harness}`,
    register(registry: RegistryRegistrar): void {
      registry.registerProvider(provider);
      registry.registerAdapter(transport);
    },
    async shutdown(): Promise<void> {
      await transport.shutdown();
    },
  };
}

export function antigravityPlugin(options: { readonly factory?: AdapterFactory; readonly skipBinaryCheck?: boolean } = {}): RuntimePlugin {
  return acpPlugin(ACP_HARNESS_DESCRIPTORS[0]!, options);
}

export function acpFleetPlugins(options: { readonly onlyInstalled?: boolean } = {}): RuntimePlugin[] {
  return ACP_HARNESS_DESCRIPTORS.filter((desc) => !options.onlyInstalled || isExecutableAvailable(desc.binaryCheck)).map(
    (desc) => acpPlugin(desc),
  );
}
