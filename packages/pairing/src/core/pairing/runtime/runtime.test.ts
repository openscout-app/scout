import { describe, expect, test } from "bun:test";

import { createPairingAdapterRegistry } from "./runtime.ts";

describe("Pairing adapter registry", () => {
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
