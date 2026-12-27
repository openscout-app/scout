import type { AgentHarness, SessionPlacement } from "@openscout/protocol";
import type { LocalAgentHarness, LocalAgentTransport } from "@openscout/agent-sessions/local";

export type AcpAdapterType =
  | "grok-acp"
  | "kimi-acp"
  | "cursor-acp"
  | "opencode-acp"
  | "devin-acp"
  | "antigravity-acp";

export interface AcpAdapterDescriptor {
  readonly adapterType: AcpAdapterType;
  readonly harness: LocalAgentHarness;
  readonly transport: LocalAgentTransport;
  readonly label: string;
}

export const GROK_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "grok-acp",
  harness: "grok",
  transport: "grok_acp",
  label: "Grok ACP",
};

export const KIMI_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "kimi-acp",
  harness: "kimi",
  transport: "kimi_acp",
  label: "Kimi Code ACP",
};

export const CURSOR_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "cursor-acp",
  harness: "cursor",
  transport: "cursor_acp",
  label: "Cursor ACP",
};

export const OPENCODE_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "opencode-acp",
  harness: "opencode",
  transport: "opencode_acp",
  label: "OpenCode ACP",
};

export const DEVIN_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "devin-acp",
  harness: "devin",
  transport: "devin_acp",
  label: "Devin ACP",
};

export const ANTIGRAVITY_ACP_DESCRIPTOR: AcpAdapterDescriptor = {
  adapterType: "antigravity-acp",
  harness: "antigravity",
  transport: "antigravity_acp",
  label: "Google Antigravity",
};

export const CODEX_CLI_BINARY_NAME = "codex";

export const ACP_ADAPTER_DESCRIPTORS: Readonly<Record<AcpAdapterType, AcpAdapterDescriptor>> = {
  "grok-acp": GROK_ACP_DESCRIPTOR,
  "kimi-acp": KIMI_ACP_DESCRIPTOR,
  "cursor-acp": CURSOR_ACP_DESCRIPTOR,
  "opencode-acp": OPENCODE_ACP_DESCRIPTOR,
  "devin-acp": DEVIN_ACP_DESCRIPTOR,
  "antigravity-acp": ANTIGRAVITY_ACP_DESCRIPTOR,
};

export function acpHarnessForAdapter(adapterType: AcpAdapterType): LocalAgentHarness {
  return ACP_ADAPTER_DESCRIPTORS[adapterType].harness;
}

export function acpTransportForAdapter(adapterType: AcpAdapterType): LocalAgentTransport {
  return ACP_ADAPTER_DESCRIPTORS[adapterType].transport;
}

export type ManagedLocalSessionTransport =
  | "codex_app_server"
  | "claude_stream_json"
  | "antigravity_acp";

export type ManagedLocalSessionHarness = "codex" | "claude" | "antigravity";

export interface ManagedLocalSessionTransportDescriptor {
  readonly transport: ManagedLocalSessionTransport;
  readonly harness: ManagedLocalSessionHarness;
  readonly displayName: string;
  readonly selectorPrefix: string;
  readonly attachable: boolean;
  readonly directAttachEndpoint: boolean;
  readonly usesThreadId: boolean;
}

export const MANAGED_LOCAL_SESSION_TRANSPORT_DESCRIPTORS: Readonly<
  Record<ManagedLocalSessionTransport, ManagedLocalSessionTransportDescriptor>
> = {
  codex_app_server: {
    transport: "codex_app_server",
    harness: "codex",
    displayName: "Codex",
    selectorPrefix: "codex",
    attachable: true,
    directAttachEndpoint: false,
    usesThreadId: true,
  },
  claude_stream_json: {
    transport: "claude_stream_json",
    harness: "claude",
    displayName: "Claude",
    selectorPrefix: "claude",
    attachable: false,
    directAttachEndpoint: false,
    usesThreadId: false,
  },
  antigravity_acp: {
    transport: "antigravity_acp",
    harness: "antigravity",
    displayName: "Antigravity",
    selectorPrefix: "antigravity",
    attachable: true,
    directAttachEndpoint: true,
    usesThreadId: false,
  },
};

export const DEFAULT_ATTACH_LOCAL_SESSION_TRANSPORT: ManagedLocalSessionTransport = "codex_app_server";

export function isManagedLocalSessionTransport(
  transport: string | undefined,
): transport is ManagedLocalSessionTransport {
  return transport === "codex_app_server"
    || transport === "claude_stream_json"
    || transport === "antigravity_acp";
}

export function managedLocalSessionTransportDescriptor(
  transport: ManagedLocalSessionTransport,
): ManagedLocalSessionTransportDescriptor {
  return MANAGED_LOCAL_SESSION_TRANSPORT_DESCRIPTORS[transport];
}

export function isAttachableManagedLocalSessionTransport(
  transport: string | undefined,
): transport is "codex_app_server" | "antigravity_acp" {
  return isManagedLocalSessionTransport(transport)
    && MANAGED_LOCAL_SESSION_TRANSPORT_DESCRIPTORS[transport].attachable;
}

export type LiveTerminalHarnessName = "claude" | "grok" | "codex" | "pi" | "kimi" | "opencode";

export const LIVE_TERMINAL_HARNESS_NAMES: Readonly<Record<LiveTerminalHarnessName, string>> = {
  claude: "Claude",
  grok: "Grok",
  codex: "Codex",
  pi: "Pi",
  kimi: "Kimi",
  opencode: "OpenCode",
};

export type CardlessSessionSpawnTransport =
  | "claude_stream_json"
  | "codex_app_server"
  | "grok_acp"
  | "kimi_acp"
  | "cursor_acp"
  | "opencode_acp"
  | "pi_rpc"
  | "antigravity_acp"
  | "devin_acp"
  | "tmux";

export type CardlessSessionTransport = CardlessSessionSpawnTransport | "pairing_bridge";

const CARDLESS_SESSION_SPAWN_TRANSPORTS: ReadonlySet<string> = new Set<CardlessSessionSpawnTransport>([
  "claude_stream_json",
  "codex_app_server",
  "grok_acp",
  "kimi_acp",
  "cursor_acp",
  "opencode_acp",
  "pi_rpc",
  "antigravity_acp",
  "devin_acp",
  "tmux",
]);

export function isCardlessSessionSpawnTransport(
  value: string,
): value is CardlessSessionSpawnTransport {
  return CARDLESS_SESSION_SPAWN_TRANSPORTS.has(value);
}

export const DEFAULT_CARDLESS_SESSION_HARNESS: AgentHarness = "claude";

export function selectCardlessTransportOverride(
  resolvedHarness: string | undefined,
  options: {
    claudeTransport?: string;
    antigravityTransport?: string;
  },
): string | undefined {
  return resolvedHarness === "antigravity" ? options.antigravityTransport : options.claudeTransport;
}

export function resolveCardlessHarnessTrustFallback(
  defaults: {
    harness: string;
    transport: CardlessSessionSpawnTransport;
    fallbackTransports: readonly string[];
  },
  options: {
    overridden: boolean;
    cwd?: string;
    isClaudeFolderTrusted: (folder: string) => boolean;
    isAntigravityFolderTrusted: (folder: string) => boolean;
    antigravityVersion: () => string | null;
    antigravityVersionSupportsTmux: (version: string | null) => boolean;
  },
): { harness: AgentHarness; transport: CardlessSessionSpawnTransport } {
  if (
    defaults.harness === "antigravity"
    && defaults.transport === "tmux"
    && !options.overridden
    && options.cwd
    && defaults.fallbackTransports.includes("antigravity_acp")
    && (
      !options.isAntigravityFolderTrusted(options.cwd)
      || !options.antigravityVersionSupportsTmux(options.antigravityVersion())
    )
  ) {
    return { harness: "antigravity", transport: "antigravity_acp" };
  }
  if (
    defaults.harness === "claude"
    && defaults.transport === "tmux"
    && !options.overridden
    && options.cwd
    && defaults.fallbackTransports.includes("claude_stream_json")
    && !options.isClaudeFolderTrusted(options.cwd)
  ) {
    return { harness: "claude", transport: "claude_stream_json" };
  }
  return {
    harness: defaults.harness as AgentHarness,
    transport: defaults.transport,
  };
}

export function harnessSupportsForegroundPlacement(harness: AgentHarness): boolean {
  return harness === "codex" || harness === "antigravity";
}

export function foregroundNativeSurfaceForHarness(harness: AgentHarness): string | null {
  if (harness === "codex") return "codex_app";
  if (harness === "antigravity") return "antigravity_app";
  return null;
}

export function transportUsesThreadId(transport: string | undefined): boolean {
  return transport === "codex_app_server";
}

export function transportUsesMetadataOnlyProviderSessionId(transport: string | undefined): boolean {
  return transport === "pi_rpc";
}

export function transportAllowsOfflineCandidateReuse(transport: string | undefined): boolean {
  return transport === "codex_app_server";
}

export function transportSupportsDirectSessionPreparation(transport: string | undefined): boolean {
  return transport === "codex_app_server"
    || transport === "claude_stream_json"
    || transport === "pi_rpc";
}

export function transportDefaultSessionPlacement(transport: string | undefined): SessionPlacement {
  return transport === "codex_app_server" ? "foreground" : "background";
}

export function harnessUsesTmuxSessionObservation(harness: string | undefined): boolean {
  return harness === "claude";
}

export function harnessFailsClosedOnUnboundHeldSession(harness: string | undefined): boolean {
  return harness === "claude" || harness === "antigravity";
}

export const ANTIGRAVITY_HARNESS = "antigravity" as const;
export const ANTIGRAVITY_ACP_TRANSPORT = "antigravity_acp" as const;
export const ANTIGRAVITY_ACP_ADAPTER_TYPE = "antigravity-acp" as const;

export function isAntigravityHarness(value: string | null | undefined): value is "antigravity" {
  return typeof value === "string" && value.trim().toLowerCase() === "antigravity";
}

export function isAntigravityAcpTransport(value: string | null | undefined): value is "antigravity_acp" {
  return value === "antigravity_acp";
}

export function isInPlaceSessionHarness(value: string | null | undefined): value is ManagedLocalSessionHarness {
  return value === "claude" || value === "codex" || value === "antigravity";
}

export function antigravityBrainDirectories(homeDir: string): string[] {
  return [
    `${homeDir}/.gemini/antigravity-cli/brain`,
    `${homeDir}/.gemini/antigravity/brain`,
    `${homeDir}/.gemini/antigravity-ide/brain`,
  ];
}
