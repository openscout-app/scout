import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Keep setup service mocks and operator attribution files out of the main test process.
test("interactive setup goes straight to local discovery and keeps explicit root overrides", async () => {
  const home = mkdtempSync(join(tmpdir(), "scout-setup-local-"));
  try {
    const child = `
      import { mock } from "bun:test";
      Object.defineProperty(process.stdin, "isTTY", {value:true});
      mock.module("node:readline/promises", () => ({createInterface() { throw Error("unexpected prompt"); }}));
      const calls = [];
      mock.module(${JSON.stringify(resolve(import.meta.dir, "../../lib/core/setup/service.ts"))}, () => ({
        runScoutSetup: async opts => {
          calls.push(opts.sourceRoots);
          throw Error("captured");
        }
      }));
      const { runSetupCommand } = await import(${JSON.stringify(resolve(import.meta.dir, "setup.ts"))});
      const { createScoutCommandContext } = await import(${JSON.stringify(resolve(import.meta.dir, "../context.ts"))});
      const context = createScoutCommandContext({ cwd: process.cwd(), env: process.env, outputMode: "plain" });
      for (const args of [[], ["--source-root","/work/alpha","--source-root","/work/beta"]]) {
        try { await runSetupCommand({...context, isTty:true}, args); }
        catch (error) { if (error.message !== "captured") throw error; }
      }
      console.log(JSON.stringify(calls));
    `;
    const result = Bun.spawn(["bun", "-e", child], {
      cwd: home, env: { ...process.env, HOME: home, OPENSCOUT_HOME: join(home, ".openscout"),
        OPENSCOUT_SUPPORT_DIRECTORY: join(home,"support"), OPENSCOUT_CONTROL_HOME: join(home,"control"),
        SSH_CONNECTION: "", SSH_TTY: "" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      result.exited, new Response(result.stdout).text(), new Response(result.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([[], ["/work/alpha", "/work/beta"]]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
