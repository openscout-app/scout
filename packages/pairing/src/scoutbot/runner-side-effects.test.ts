import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutBrokerContext } from "../core/broker/service.ts";
import { startScoutbotRunner } from "./runner.ts";
import { ScoutbotThreadMapStore } from "./thread-map.ts";

// What a runner does to the runtime on its own, before anyone asks it
// anything. The context is handed in, so the host's own runtime cannot stand
// in for the fake runtime below.
const emptySnapshot = () => ({ nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: {} });
const loadBrokerContext = async (baseUrl?: string) =>
  ({ baseUrl, node: { id: "node-1" }, snapshot: emptySnapshot() }) as unknown as ScoutBrokerContext;

const quiet = { info: () => undefined, warn: () => undefined };
const cleanups: Array<() => void> = [];
afterAll(() => { for (const cleanup of cleanups) cleanup(); });

function fakeRuntime() {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      // No claim capability: the runner answers at once, in claimless mode.
      if (path === "/v1/assistant-claims") return new Response("not found", { status: 404 });
      return Response.json({ ok: true });
    },
  });
  const directory = mkdtempSync(join(tmpdir(), "scoutbot-side-effects-"));
  cleanups.push(() => { server.stop(true); rmSync(directory, { recursive: true, force: true }); });
  return {
    calls,
    directory,
    baseUrl: `http://127.0.0.1:${server.port}`,
    threadMap: new ScoutbotThreadMapStore(join(directory, "threads.json")),
  };
}

describe("scoutbot runner side effects", () => {
  test("booting registers Scoutbot but starts no model session", async () => {
    const runtime = fakeRuntime();
    const handle = await startScoutbotRunner({
      brokerBaseUrl: runtime.baseUrl,
      currentDirectory: runtime.directory,
      threadMap: runtime.threadMap,
      loadBrokerContext,
      log: quiet,
    });
    try {
      // Wait for registration however slow the host is, then long enough for
      // a launch that would follow it.
      for (let waited = 0; waited < 10_000 && !runtime.calls.includes("POST /v1/endpoints"); waited += 50) {
        await Bun.sleep(50);
      }
      await Bun.sleep(500);
      expect(runtime.calls).toContain("POST /v1/endpoints");
      expect(runtime.calls.filter((call) => call.includes("/v1/local-sessions"))).toEqual([]);
    } finally {
      await handle.stop();
    }
  });

  test("listing threads keeps the session the last reply recorded", async () => {
    const runtime = fakeRuntime();
    const handle = await startScoutbotRunner({
      brokerBaseUrl: runtime.baseUrl,
      currentDirectory: runtime.directory,
      threadMap: runtime.threadMap,
      loadBrokerContext,
      log: quiet,
    });
    try {
      const thread = await runtime.threadMap.ensureDefaultThread({ snapshot: emptySnapshot() as never });
      await runtime.threadMap.setThreadTransportSessionId(thread.threadId, "codex-thread-1");
      await handle.getThreads();
      expect((await runtime.threadMap.getThread(thread.threadId))?.transportSessionId).toBe("codex-thread-1");
    } finally {
      await handle.stop();
    }
  });
});
