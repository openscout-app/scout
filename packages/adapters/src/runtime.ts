// @openscout/adapters — Pure Pi-style runtime assembly via RuntimePlugin[].
// Zero hardcoded harness fields or pools bag — everything composes through registry.use(plugin).

import {
  EventBus,
  Registry,
  RoutingPipeline,
  ScoutStore,
  type BootRecoveryReport,
  type RemoteForwarder,
  type RuntimePlugin,
} from "@openscout/core";
import { acpFleetPlugins } from "./acp/plugins.js";
import { claudePlugin } from "./claude/plugin.js";
import { codexPlugin } from "./codex/plugin.js";
import { HarnessDiskResolver } from "./disk-resolver.js";
import { GoldenBaseSessionResolver } from "./golden-base-resolver.js";
import { piPlugin } from "./pi/plugin.js";

export interface ScoutRuntimeOptions {
  readonly localNodeId: string;
  readonly localAliases?: readonly string[];
  readonly defaultHarness?: string | null;
  readonly storePath?: string;
  readonly lockFile?: boolean;
  readonly forwarder?: RemoteForwarder;
  /** Override the exact set of RuntimePlugins to mount. Defaults to the structured-protocol fleet. */
  readonly plugins?: readonly RuntimePlugin[];
  /** Additional plugins appended after the default plugins. */
  readonly extraPlugins?: readonly RuntimePlugin[];
  /** Override directory scanned for `<name>/base-session.json` golden-base fork specialists. */
  readonly goldenAgentsDir?: string;
  /** When using default plugins, only register ACP harnesses whose binaries exist on PATH. */
  readonly onlyInstalledAcp?: boolean;
}

export interface ScoutRuntime {
  readonly store: ScoutStore;
  readonly registry: Registry;
  readonly events: EventBus;
  readonly pipeline: RoutingPipeline;
  readonly bootRecovery: BootRecoveryReport;
  shutdown(): Promise<void>;
}

export function defaultStructuredPlugins(options: { readonly onlyInstalledAcp?: boolean } = {}): RuntimePlugin[] {
  return [
    claudePlugin(),
    codexPlugin(),
    ...acpFleetPlugins({ onlyInstalled: options.onlyInstalledAcp }),
    piPlugin(),
  ];
}

const LEGACY_TRANSPORT_TO_HARNESS: Readonly<Record<string, string>> = {
  claude_stream_json: "claude",
  codex_app_server: "codex",
  pi_rpc: "pi",
  antigravity_acp: "antigravity",
  kimi_acp: "kimi",
  grok_acp: "grok",
  opencode_acp: "opencode",
  cursor_acp: "cursor",
  devin_acp: "devin",
};

export function harnessForLegacyTransport(transport: string | undefined): string | undefined {
  return typeof transport === "string" ? LEGACY_TRANSPORT_TO_HARNESS[transport] : undefined;
}

export function legacyViaForHarness(harness: string): "claude-channel" | "codex-daemon" | "herdr" {
  if (harness === "claude") return "claude-channel";
  if (harness === "codex") return "codex-daemon";
  return "herdr";
}

export function legacyViaForAdapter(adapterId: string, harness: string): "claude-channel" | "codex-daemon" | "herdr" {
  if (adapterId === "claude-channel") return "claude-channel";
  return legacyViaForHarness(harness);
}

export function createScoutRuntime(options: ScoutRuntimeOptions): ScoutRuntime {
  const events = new EventBus();
  const store = new ScoutStore({
    path: options.storePath,
    lockFile: options.lockFile,
    onChange: (change) => events.emit({ type: "change", change }),
  });

  const registry = new Registry();
  registry.registerResolver(new HarnessDiskResolver(registry));
  registry.registerResolver(new GoldenBaseSessionResolver({ agentsDir: options.goldenAgentsDir }));

  const plugins = options.plugins ?? defaultStructuredPlugins({ onlyInstalledAcp: options.onlyInstalledAcp });
  for (const plugin of plugins) {
    registry.use(plugin);
  }
  for (const plugin of options.extraPlugins ?? []) {
    registry.use(plugin);
  }

  const pipeline = new RoutingPipeline({
    store,
    registry,
    events,
    localNodeId: options.localNodeId,
    localAliases: options.localAliases,
    defaultHarness: options.defaultHarness ?? null,
    forwarder: options.forwarder,
  });

  const bootRecovery = store.recoverOnBoot(pipeline.ownerEpoch);

  return {
    store,
    registry,
    events,
    pipeline,
    bootRecovery,
    async shutdown(): Promise<void> {
      await registry.shutdown();
      store.close();
    },
  };
}
