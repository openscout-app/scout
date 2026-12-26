import { describe, expect, test } from "bun:test";

import { Bridge } from "./bridge/bridge.ts";
import { createPairingAdapterRegistry } from "./runtime.ts";

describe("Pairing adapter registry", () => {
  test("only session demand starts defaults and only untouched defaults drain", async () => {
    const factory = createPairingAdapterRegistry().openai!;
    let starts = 0;
    const bridge = new Bridge({
      adapters: { configured: async config => {
        starts++;
        const adapter = await factory(config);
        adapter.send = () => {}; // Simulate a prompt before the first turn event.
        return adapter;
      } },
      sessions: [{ adapter: "configured", name: "Default", options: { baseUrl: "http://localhost", model: "test" } }],
    });
    try {
      expect(bridge.listSessions()).toEqual([]);
      expect(starts).toBe(0);
      await Promise.all([bridge.ensureConfiguredSessions(), bridge.ensureConfiguredSessions()]);
      expect(starts).toBe(1);
      expect(bridge.hasPersistentSessions(1)).toBe(false);
      await bridge.drainUnusedDefaults();
      expect(bridge.listSessions()).toEqual([]);
      await bridge.ensureConfiguredSessions();
      expect(starts).toBe(2);
      const sessionId = bridge.listSessions()[0]!.id;
      bridge.send({ sessionId, text: "Hello" });
      expect(bridge.hasPersistentSessions(1)).toBe(true);
      await bridge.drainUnusedDefaults();
      expect(bridge.listSessions().map(session => session.id)).toEqual([sessionId]);
    } finally {
      await bridge.shutdown();
    }
  });

  test("registers every OpenCode compatibility path", async () => {
    const adapters = createPairingAdapterRegistry();

    for (const adapterType of ["opencode", "opencode-v2", "opencode-acp"] as const) {
      const factory = adapters[adapterType];
      expect(typeof factory).toBe("function");
      expect((await factory({ sessionId: `test-${adapterType}` })).type).toBe(adapterType);
    }
  });

  test("loads only the requested adapter and merges configured defaults", async () => {
    // A fresh module cache is essential: other tests import the public barrel.
    const child = Bun.spawn([process.execPath, "-e", `
      import { Bridge } from "./bridge/bridge.ts";
import { createPairingAdapterRegistry } from "./runtime.ts";
      import { SessionRegistry } from "@openscout/agent-sessions/registry";
      const loaded = () => Object.keys(require.cache)
        .filter(path => path.includes("/agent-sessions/src/adapters/") && path.endsWith("/adapter.ts"))
        .map(path => path.split("/").at(-2));
      const adapters = createPairingAdapterRegistry({
        custom: { type: "openai", options: { baseUrl: "http://localhost", model: "default" } },
        invalid: { type: "missing" },
      });
      const registry = new SessionRegistry({ adapters });
      const before = loaded();
      const session = await registry.createSession("custom", { options: { model: "override" } });
      console.log(JSON.stringify({ before, after: loaded(), skipped: !adapters.invalid, model: session.model }));
      await registry.shutdown();
    `], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(code, stderr).toBe(0);
    expect(stderr).toContain('config adapter "invalid" references unknown type "missing" — skipped');
    expect(JSON.parse(stdout)).toEqual({ before: [], after: ["openai-compat"], skipped: true, model: "override" });
  });
});
