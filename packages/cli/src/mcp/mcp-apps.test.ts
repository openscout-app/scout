import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScoutMcpServer } from "./scout-mcp.ts";
import {
  deriveFlightLifecycle,
  extractSafeFilePaths,
  readSafeArtifactPreview,
  SCOUT_ARTIFACTS_APP_URI,
  SCOUT_FLIGHT_TAIL_APP_URI,
  SCOUT_MCP_APP_MIME_TYPE,
  SCOUT_SHOW_PREVIEW_APP_URI,
} from "./mcp-apps.ts";

describe("Scout MCP Apps (previews, task lifecycle, persistent panel)", () => {
  test("extractSafeFilePaths collects workspace paths and strips obvious secrets", () => {
    const text = [
      "Changed /Users/arach/dev/app/index.html and `/Users/arach/dev/app/video.mp4`.",
      "Ignored /Users/arach/dev/app/.env and /Users/arach/.ssh/id_ed25519 and /tmp/secret-token.json.",
      "Duplicate /Users/arach/dev/app/index.html should only appear once.",
    ].join("\n");
    expect(extractSafeFilePaths(text)).toEqual([
      "/Users/arach/dev/app/index.html",
      "/Users/arach/dev/app/video.mp4",
    ]);
  });

  test("deriveFlightLifecycle normalizes task phases, host, harness, and cancel guard", () => {
    expect(
      deriveFlightLifecycle({
        state: "queued",
        targetAgentId: "dev.air-local",
        harness: "claude",
        startedAt: 1000,
        completedAt: null,
      }),
    ).toMatchObject({
      phase: "queued",
      terminal: false,
      canCancel: true,
      host: "air-local",
      harness: "claude",
    });

    expect(
      deriveFlightLifecycle(
        {
          state: "completed",
          targetAgentId: "reviewer.mini",
          harness: null,
          startedAt: 1000,
          completedAt: 5500,
        },
        [{ source: "codex", kind: "tool", summary: "done" }],
      ),
    ).toMatchObject({
      phase: "completed",
      terminal: true,
      canCancel: false,
      host: "mini",
      harness: "codex",
      durationMs: 4500,
    });
  });

  test("readSafeArtifactPreview reads text and SVG images safely and rejects secret paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-preview-test-"));
    try {
      const mdPath = join(dir, "notes.md");
      writeFileSync(mdPath, "# Hello Scout\nLine 2\n", "utf8");
      const mdPreview = readSafeArtifactPreview(mdPath);
      expect(mdPreview.ok).toBe(true);
      expect(mdPreview.kind).toBe("text");
      expect(mdPreview.content).toContain("# Hello Scout");

      const svgPath = join(dir, "icon.svg");
      writeFileSync(svgPath, "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", "utf8");
      const svgPreview = readSafeArtifactPreview(svgPath);
      expect(svgPreview.ok).toBe(true);
      expect(svgPreview.kind).toBe("image");
      expect(svgPreview.dataUri?.startsWith("data:image/svg+xml;base64,")).toBe(true);

      const secretPreview = readSafeArtifactPreview("/Users/arach/.ssh/id_ed25519");
      expect(secretPreview.ok).toBe(false);
      expect(secretPreview.kind).toBe("error");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registers all three ui:// apps, show preview meta, and app-only preview/cancel tools", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-mcp-apps-"));
    const sampleFile = join(tempDir, "scene1.html");
    writeFileSync(sampleFile, "<div>Scout preview</div>", "utf8");

    const server = createScoutMcpServer({
      defaultCurrentDirectory: tempDir,
      env: { OPENSCOUT_MCP_PROFILE: "default,apps" },
      dependencies: {
        getFlight: async (_brokerUrl, flightId) => ({
          id: flightId,
          invocationId: "inv-test-1",
          requesterId: "operator",
          targetAgentId: "dev.air-local",
          state: "running",
          summary: `Editing ${sampleFile}`,
          startedAt: 1700000000000,
          metadata: { sessionId: "sess-1", harness: "claude" },
        }) as any,
        readTailEvents: async () => ({
          generatedAt: 1700000001000,
          limit: 20,
          cursor: "c1",
          events: [
            {
              ts: 1700000001000,
              kind: "tool",
              source: "claude",
              sessionId: "sess-1",
              summary: "edit_file scene1.html",
            } as any,
          ],
        }),
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-host", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const resources = await client.listResources();
      const uris = resources.resources.map((r) => r.uri).sort();
      expect(uris).toEqual([
        SCOUT_ARTIFACTS_APP_URI,
        SCOUT_FLIGHT_TAIL_APP_URI,
        SCOUT_SHOW_PREVIEW_APP_URI,
      ]);
      for (const r of resources.resources) {
        expect(r.mimeType).toBe(SCOUT_MCP_APP_MIME_TYPE);
        const csp = (r._meta as any)?.ui?.csp;
        expect(Array.isArray(csp?.frameDomains)).toBe(true);
        expect(csp.frameDomains).toContain("http://127.0.0.1:43120");
        expect(csp.frameDomains).toContain("http://localhost:43120");
      }

      const tailDoc = await client.readResource({ uri: SCOUT_FLIGHT_TAIL_APP_URI });
      const tailHtml = String((tailDoc.contents[0] as any)?.text ?? "");
      expect(tailHtml).toContain("Follow task");
      expect(tailHtml).toContain("In-app browser");
      expect(tailHtml).toContain("follow-drawer");

      const showDoc = await client.readResource({ uri: SCOUT_SHOW_PREVIEW_APP_URI });
      expect((showDoc.contents[0] as any)?.text).toContain("Scout Show Preview");

      const tools = await client.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));

      expect((byName.get("ask")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("invocations_get")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("invocations_wait")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("show")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_SHOW_PREVIEW_APP_URI);

      const artifactsMeta = byName.get("scout_artifacts")?._meta as any;
      expect(artifactsMeta?.ui?.resourceUri).toBe(SCOUT_ARTIFACTS_APP_URI);
      expect(artifactsMeta?.["com.google.antigravity/ui"]?.entrypoints).toEqual([
        { type: "aux_pane", title: "Scout" },
        { type: "global", title: "Scout" },
      ]);

      expect((byName.get("scout_flight_tail")?._meta as any)?.ui?.visibility).toEqual(["app"]);
      expect((byName.get("scout_artifact_preview")?._meta as any)?.ui?.visibility).toEqual(["app"]);
      expect((byName.get("scout_flight_cancel")?._meta as any)?.ui?.visibility).toEqual(["app"]);

      // App-only live tail snapshot call with lifecycle metadata
      const tailRes = await client.callTool({
        name: "scout_flight_tail",
        arguments: { flightId: "flt-123", limit: 10 },
      });
      const tailSc = (tailRes as any).structuredContent;
      expect(tailSc.flightId).toBe("flt-123");
      expect(tailSc.phase).toBe("running");
      expect(tailSc.host).toBe("air-local");
      expect(tailSc.harness).toBe("claude");
      expect(tailSc.events).toHaveLength(1);
      expect(tailSc.files).toEqual([sampleFile]);

      // App-only artifact preview call
      const previewRes = await client.callTool({
        name: "scout_artifact_preview",
        arguments: { path: sampleFile },
      });
      const previewSc = (previewRes as any).structuredContent;
      expect(previewSc.ok).toBe(true);
      expect(previewSc.kind).toBe("text");
      expect(previewSc.content).toBe("<div>Scout preview</div>");

      // Entrypoint launch calls scout_artifacts with empty {}
      const artRes = await client.callTool({
        name: "scout_artifacts",
        arguments: {},
      });
      const artSc = (artRes as any).structuredContent;
      expect(Array.isArray(artSc.shows)).toBe(true);
      expect(Array.isArray(artSc.flights)).toBe(true);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("Antigravity lifecycle hook handles SessionStart and Stop with continuationActive guard", async () => {
    const hookScript = resolve(import.meta.dir, "../../../../plugins/antigravity/hooks/scout-lifecycle.mjs");
    const tempDir = mkdtempSync(join(tmpdir(), "scout-hook-test-"));
    const snapshotFile = join(tempDir, "snapshot.json");
    writeFileSync(
      snapshotFile,
      JSON.stringify({
        flights: {
          "flt-live-1": {
            id: "flt-live-1",
            state: "running",
            targetAgentId: "dev.air-local",
            metadata: { replyToSessionId: "conv-abc" },
          },
        },
      }),
      "utf8",
    );

    async function runHook(payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
      const proc = Bun.spawn(["node", hookScript], {
        env: { ...process.env, OPENSCOUT_HOOK_SNAPSHOT_FILE: snapshotFile, ...extraEnv },
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return JSON.parse(out);
    }

    try {
      const startOut = await runHook({ hookEventName: "SessionStart", conversationId: "conv-abc" });
      expect(startOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("flt-live-1");

      const stopOwned = await runHook({
        hookEventName: "Stop",
        conversationId: "conv-abc",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      });
      expect(stopOwned.decision).toBe("continue");
      expect(stopOwned.reason).toContain("flt-live-1");

      // Anti-loop guard when continuationActive is already true
      const stopLoopGuard = await runHook({
        hookEventName: "Stop",
        conversationId: "conv-abc",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: true,
      });
      expect(stopLoopGuard).toEqual({});

      // Unrelated conversation is never blocked
      const stopOther = await runHook({
        hookEventName: "Stop",
        conversationId: "conv-other",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      });
      expect(stopOther).toEqual({});

      // Offline / unreadable snapshot fails open cleanly
      const offline = await runHook(
        { hookEventName: "SessionStart", conversationId: "conv-abc" },
        { OPENSCOUT_HOOK_SNAPSHOT_FILE: join(tempDir, "missing.json") },
      );
      expect(offline).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
