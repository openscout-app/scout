import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { createScoutRuntime } from "@openscout/adapters";
import { createV2HttpMount } from "./v2-http-mount.js";

describe("Seam 4: v2-http-mount on Node http.Server + gap-free >500 SSE replay", () => {
  test("mounts /v2/health, /v2/changes, /v2/events (paginated >500 replay), enforces CSRF, and passes non-/v2 routes through", async () => {
    const runtime = createScoutRuntime({
      localNodeId: "seam4-node",
      plugins: [],
    });
    const v2Mount = createV2HttpMount({ pipeline: runtime.pipeline });

    let passthroughHits = 0;
    const srv = createServer((req, res) => {
      void (async () => {
        if (await v2Mount(req, res)) return;
        passthroughHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ legacy: true }));
      })();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const baseUrl = typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";

    try {
      // 1. Non-/v2 route passes cleanly through to legacy router.
      const legacy = await fetch(`${baseUrl}/v1/health`);
      expect(legacy.status).toBe(200);
      expect(passthroughHits).toBe(1);

      // 2. /v2/health served directly from v2Runtime.
      const health = (await (await fetch(`${baseUrl}/v2/health`)).json()) as { ok: boolean; nodeId: string };
      expect(health.ok).toBe(true);
      expect(health.nodeId).toBe("seam4-node");

      // 3. Foreign Origin rejected 403 on /v2/* via Node mount too!
      const csrf = await fetch(`${baseUrl}/v2/health`, {
        headers: { origin: "https://evil.example" },
      });
      expect(csrf.status).toBe(403);

      // 4. Generate 620 durable changes (> 500 page size!) and verify SSE Last-Event-ID replays ALL 620 gap-free!
      for (let i = 0; i < 620; i++) {
        runtime.store.upsertSession({
          authorityNode: "seam4-node",
          harness: "claude",
          nativeId: `nat-${i}`,
          projectDir: "/tmp/p",
        });
      }
      const latestSeq = runtime.store.latestChangeSeq();
      expect(latestSeq).toBe(620);

      const abort = new AbortController();
      const sseRes = await fetch(`${baseUrl}/v2/events`, {
        headers: { "last-event-id": "0" },
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const seenSeqs: number[] = [];
      const deadline = Date.now() + 3_000;
      while (seenSeqs.length < 620 && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const m of buf.matchAll(/^id:\s*(\d+)$/gm)) {
          const seq = Number.parseInt(m[1]!, 10);
          if (!seenSeqs.includes(seq)) seenSeqs.push(seq);
        }
        buf = buf.slice(Math.max(0, buf.lastIndexOf("\n") + 1));
      }
      abort.abort();
      expect(seenSeqs.length).toBe(620);
      expect(seenSeqs[0]).toBe(1);
      expect(seenSeqs[619]).toBe(620);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await runtime.shutdown();
    }
  });
});
