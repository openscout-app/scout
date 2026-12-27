import { expect, test } from "bun:test";
import manifest from "../package.json";

const prefix = "@openscout/runtime/";
const instanceEnvironment = () => [
  process.env.OPENSCOUT_INSTANCE,
  process.env.OPENSCOUT_HOME,
  process.env.OPENSCOUT_SUPPORT_DIRECTORY,
  process.env.OPENSCOUT_CONTROL_HOME,
];
const facadeSources = {
  client: [
    "./announcement.js", "broker-api", "./broker-flight-wait.js", "delivery-client", "web-full-client", "broker-trpc-router",
    "mcp-events", "mcp-event-webhook", "remote-tail", "./loopback-proof.js", "./loopback-key-file.js", "./broker-client-records.js",
    "./agent-directory.js", "./tool-use-index/schema.js",
  ],
  daemon: [
    "broker-process-manager", "local-edge", "host-attention", "pairing-supervisor",
    "pairing-local-socket", "inherited-descriptors", "broker-core-service", "repo-watch",
    "./systemd-user-service.js",
  ],
  config: [
    "support-paths", "scout-home", "home-migrate", "local-config", "user-config", "user-config-fields",
    "crew", "instance", "path-trust", "./layered-config.js",
  ],
  setup: ["./setup.js", "onboarding", "openscout-discovery", "diagnostic-report", "core-report", "system-probes"],
  harnesses: [
    "harness-catalog", "harness-topology", "harness-model-preferences", "local-agents",
    "local-agent-harnesses", "control-plane-agents", "scoutbot-role", "agent-workspace", "agent-workspace-retirement",
    "./agent-workspace-gc.js", "live-terminal-session", "terminal-environment", "in-place", "tail", "pi-rpc",
    "claude-stream-json", "claude-statusline", "./harness-hooks.js", "./session-control-hooks.js", "./lifecycle/install.js", "./prompt.js", "tool-resolution", "broker-runtime-profiles",
    "runtime-list-preferences",
  ],
  mesh: [
    "mesh-dial-order", "mesh-node-state", "mesh-peer-filter", "mesh-join", "mesh/tailscale",
    "mesh/iroh-bridge", "mesh-bridge-config", "mesh/node-identity", "mesh/access",
    "mesh/peer-auth", "mesh/local-auth", "mesh/client-wire", "open-scout-network", "relay-transport",
    "./mesh-bridge-extension.js", "./mesh-bridge-supervisor.js", "./mesh-rendezvous.js",
    "./post-quantum-policy.js",
  ],
  "pairing-security": [
    "pairing-security/noise", "pairing-security/identity", "pairing-security/transport",
    "pairing-security/trust-owner",
  ],
  routing: [
    "registry", "./routing/index.js", "provisional-agent-names", "scout-bridge-command",
    "dist-access", "./account-record.js", "conversations", "conversations/legacy-ids",
  ],
  storage: ["schema", "sqlite-adapter", "drizzle", "attachments", "./state-storage-budget.js", "./search-records.js", "./deputy-evaluator.js", "./deputy-ledger.js", "./spine/work-cutover-surface.js", "./sqlite-table-sizes.js"],
  extensions: ["scout-extensions", "extension-channel-host", "shared-mcp"],
};

// Only these named bindings are public from their source modules.
const namedSources: Record<string, () => Promise<Record<string, unknown>>> = {
  harnesses: async () => {
    const { detectRexBlockHarness } = await import("./rex-terminal.js");
    return { detectRexBlockHarness };
  },
  setup: async () => {
    const { bindWatch } = await import("./watch-setup.js");
    return { bindWatch };
  },
  storage: async () => {
    const { queryToolUseIndex, summarizeToolUseIndex } = await import("./tool-use-index/store.js");
    return { queryToolUseIndex, summarizeToolUseIndex };
  },
};

for (const [facade, sources] of Object.entries(facadeSources)) {
  test(`${facade} exposes exactly its declared runtime bindings`, async () => {
    const instanceBeforeImport = instanceEnvironment();
    const actual = await import(prefix + facade);
    expect(instanceEnvironment()).toEqual(instanceBeforeImport);
    const expected = new Map<string, unknown>(Object.entries(await namedSources[facade]?.() ?? {}));

    for (const source of sources) {
      // Read old entrypoints that now resolve to a facade, and facade-only modules, directly.
      const original = await import(source.startsWith("./") ? source : prefix + source);
      for (const [name, value] of Object.entries(original)) {
        const publicName = source === "drizzle" && name === "briefingsTable" ? "drizzleBriefingsTable"
          : source === "agent-workspace-retirement" && name === "listScoutWorktrees" ? "listScoutWorktreeRetirementCandidates"
          : name;
        // Identical re-exports are OK; distinct bindings must have distinct names.
        if (expected.has(publicName)) {
          expect(value, `${source} conflicts on ${publicName}`).toBe(expected.get(publicName));
        }
        expected.set(publicName, value);
      }
    }

    expect(Object.keys(actual).sort()).toEqual([...expected.keys()].sort());
    for (const [name, value] of expected) {
      expect(actual[name], name).toBe(value);
    }
  });
}

test("prunes unused package subpaths and keeps manifest lookup available", () => {
  for (const name of [
    "local-agent-template", "solo-pro", "instance-bootstrap", "memory-snapshot",
    "runtime-adapters", "codex-app-server", "scout-agent-cards", "lan-network", "agent-workspace-gc",
  ]) {
    expect(Object.hasOwn(manifest.exports, `./${name}`), name).toBe(false);
  }
  expect(manifest.exports["./package.json"]).toBe("./package.json");
});
