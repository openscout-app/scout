import { planOf } from "./apps/plan.ts";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { getScoutdProbeClient, ScoutdExecResponseError, setExecSystemSpawnForTests } from "@openscout/runtime/system-probes";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScoutMcpServer } from "./scout-mcp.ts";
import { openCardPage } from "./apps/test-helpers/card-page.ts";
import { openScoutLink, workLink } from "./apps/work-link.ts";
import { downscaleImageToJpeg } from "./image-downscale.ts";
import { noisyPng } from "./test-helpers/noisy-png.ts";
import {
  ARTIFACT_PREVIEW_IMAGE_CAP,
  deriveFlightLifecycle,
  detectBeforeAfterPairs,
  extractSafeFilePaths,
  readScoutMcpAppHtml,
  SCOUT_MCP_APP_HTML_FILES,
  SCOUT_MCP_APP_PROMPT_MAX_CHARS,
  truncatePrompt,
  readCapturePreview,
  readSafeArtifactPreview,
  SCOUT_ARTIFACTS_APP_URI,
  SCOUT_BOARD_APP_URI,
  SCOUT_VERIFICATION_APP_URI,
  SCOUT_HANDOFF_APP_URI,
  SCOUT_WORK_APP_URI,
  SCOUT_DECISION_APP_URI,
  SCOUT_FLIGHT_TAIL_APP_URI,
  SCOUT_MCP_APP_MIME_TYPE,
  SCOUT_RADAR_APP_URI,
  SCOUT_ROOMS_APP_URI,
  SCOUT_SHOW_PREVIEW_APP_URI,
  SCOUT_VIEW_APP_URI,
  SCOUT_VIEWPORT_APP_URI,
} from "./mcp-apps.ts";

describe("Scout MCP Apps (previews, task lifecycle, persistent panel)", () => {
  // Optional Work, Show and viewport reads must stay off the installed runtime.
  // The viewport client uses process.env. Servers with an explicit env
  // resolve the broker from that object alone, even when it's empty.
  const offlineBroker = { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" };
  const brokerKeys = ["OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_SOCKET_PATH"] as const;
  const saved = new Map<string, string | undefined>();
  beforeAll(() => {
    for (const key of brokerKeys) saved.set(key, process.env[key]);
    process.env.OPENSCOUT_BROKER_URL = offlineBroker.OPENSCOUT_BROKER_URL;
    delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
  });
  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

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

  test("truncatePrompt trims, drops empty prompts, and caps long ones", () => {
    expect(truncatePrompt("  hi  ")).toBe("hi");
    expect(truncatePrompt("   ")).toBeNull();
    expect(truncatePrompt(null)).toBeNull();
    const long = truncatePrompt("x".repeat(SCOUT_MCP_APP_PROMPT_MAX_CHARS + 50))!;
    expect(long).toHaveLength(SCOUT_MCP_APP_PROMPT_MAX_CHARS + 1);
    expect(long.endsWith("…")).toBe(true);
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

      // Symlink escape and out-of-root reads are blocked when allowedRoots is enforced.
      const outsideDir = mkdtempSync(join(tmpdir(), "scout-preview-outside-"));
      try {
        const outsideFile = join(outsideDir, "notes.txt");
        writeFileSync(outsideFile, "outside secret payload", "utf8");
        const escapeLink = join(dir, "escape.txt");
        symlinkSync(outsideFile, escapeLink);

        expect(readSafeArtifactPreview(outsideFile, 24_000, { allowedRoots: [dir] }).ok).toBe(false);
        expect(readSafeArtifactPreview(escapeLink, 24_000, { allowedRoots: [dir] }).ok).toBe(false);
        expect(readSafeArtifactPreview(mdPath, 24_000, { allowedRoots: [dir] }).ok).toBe(true);

        // A symlinked root that resolves to $HOME or / must be excluded after canonicalization.
        const homeAlias = join(dir, "home-alias");
        symlinkSync(homedir(), homeAlias);
        expect(readSafeArtifactPreview(outsideFile, 24_000, { allowedRoots: [homeAlias, "/"] }).ok).toBe(false);

        // Bounded prefix read truncates large text files without returning the full body.
        const bigLog = join(dir, "big.log");
        writeFileSync(bigLog, "x".repeat(8_192), "utf8");
        const bounded = readSafeArtifactPreview(bigLog, 1_024, { allowedRoots: [dir] });
        expect(bounded.ok).toBe(true);
        expect(bounded.kind).toBe("text");
        expect(bounded.truncated).toBe(true);
        expect(bounded.size).toBe(8_192);
        expect(bounded.content?.length).toBe(1_024);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }

      expect(
        detectBeforeAfterPairs([
          "/tmp/hero-before.png",
          "/tmp/hero-after.png",
          "/tmp/notes.md",
          "/tmp/card_before.webp",
          "/tmp/card_after.webp",
        ]),
      ).toEqual([
        { stem: "hero", before: "/tmp/hero-before.png", after: "/tmp/hero-after.png" },
        { stem: "card", before: "/tmp/card_before.webp", after: "/tmp/card_after.webp" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const sibling of ["older", "newer", "symlink"] as const) {
    test(`capture ignores an unrelated ${sibling} preview sibling without changing it`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "scout-capture-sibling-"));
      try {
        const capture = join(dir, "frame.png");
        const adjacent = capture + ".preview.jpg";
        const target = sibling === "symlink" ? join(dir, "owner.jpg") : adjacent;
        const original = noisyPng(800, 400, 42);
        const unrelated = await downscaleImageToJpeg(noisyPng(64, 64, 7), ARTIFACT_PREVIEW_IMAGE_CAP);
        if (!unrelated.ok) throw new Error(unrelated.error);
        writeFileSync(capture, original);
        writeFileSync(target, unrelated.bytes);
        if (sibling === "symlink") symlinkSync(target, adjacent);
        const when = new Date(Date.now() + (sibling === "older" ? -60_000 : 60_000));
        utimesSync(target, when, when);
        const before = statSync(target);
        const files = readdirSync(dir);
        const cold = await readCapturePreview(capture, { generate: false });
        const result = await readCapturePreview(capture);
        const after = statSync(target);
        expect(readFileSync(target).equals(unrelated.bytes)).toBe(true);
        expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
        if (sibling === "symlink") expect(readlinkSync(adjacent)).toBe(target);
        expect(readdirSync(dir)).toEqual(files);
        expect(cold.dataUri === undefined).toBe(true);
        const expected = await downscaleImageToJpeg(original, ARTIFACT_PREVIEW_IMAGE_CAP);
        if (!expected.ok) throw new Error(expected.error);
        expect(result.dataUri === "data:image/jpeg;base64," + Buffer.from(expected.bytes).toString("base64")).toBe(true);
        const warm = await readCapturePreview(capture, { generate: false });
        expect(warm.dataUri === result.dataUri).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("same-stem PNG and JPEG captures keep distinct, reusable previews", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "scout-capture-pair-")));
    try {
      const png = join(dir, "frame.png");
      const jpg = join(dir, "frame.jpg");
      const encoded = await downscaleImageToJpeg(noisyPng(1600, 800, 2), 2_000_000);
      if (!encoded.ok) throw new Error(encoded.error);
      expect(encoded.bytes.length).toBeGreaterThan(ARTIFACT_PREVIEW_IMAGE_CAP);
      writeFileSync(png, noisyPng(800, 400));
      writeFileSync(jpg, encoded.bytes);
      const first = await readCapturePreview(png);
      const second = await readCapturePreview(jpg);
      expect(first).toMatchObject({ kind: "image", sourceWidth: 800 });
      expect(second).toMatchObject({ kind: "image", sourceWidth: 1600 });
      expect(readdirSync(dir).sort()).toEqual(["frame.jpg", "frame.png"]);
      expect(first.dataUri === second.dataUri).toBe(false);
      for (const [path, preview] of [[png, first], [jpg, second]] as const) {
        expect(preview.previewSize!).toBeLessThanOrEqual(ARTIFACT_PREVIEW_IMAGE_CAP);
        const cached = await readCapturePreview(path, { generate: false, allowedRoots: [dir] });
        expect(cached.dataUri === preview.dataUri).toBe(true);
      }
      expect(readFileSync(jpg).equals(encoded.bytes)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("viewport reuse is bounded and requires the original capture to still exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-preview-eviction-"));
    try {
      const png = noisyPng(512, 384);
      expect(png.length).toBeGreaterThan(ARTIFACT_PREVIEW_IMAGE_CAP);
      const files = Array.from({ length: 9 }, (_, index) => join(dir, index + ".png"));
      for (const path of files) {
        writeFileSync(path, png);
        expect((await readCapturePreview(path, { generate: false })).dataUri).toBeUndefined();
        expect((await readCapturePreview(path)).downscaled).toBe(true);
      }
      expect((await readCapturePreview(files[0]!, { generate: false })).dataUri).toBeUndefined();
      expect((await readCapturePreview(files[1]!, { generate: false })).downscaled).toBe(true);
      rmSync(files[1]!);
      expect((await readCapturePreview(files[1]!, { generate: false })).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("capture bounds and unavailable image support fall back without writing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-capture-bounds-"));
    const capture = join(dir, "frame.png");
    try {
      writeFileSync(capture, noisyPng(64, 64));
      truncateSync(capture, ARTIFACT_PREVIEW_IMAGE_CAP);
      const exact = await readCapturePreview(capture);
      expect(exact).toMatchObject({ kind: "image", size: ARTIFACT_PREVIEW_IMAGE_CAP, mime: "image/png" });
      expect(exact.downscaled).toBeUndefined();
      writeFileSync(capture, noisyPng(800, 400));
      const runtime = Bun as unknown as { Image?: unknown };
      const saved = runtime.Image;
      try {
        runtime.Image = undefined;
        const fallback = await readCapturePreview(capture);
        expect(fallback.previewError).toContain("unavailable");
        expect(fallback.dataUri).toBeUndefined();
      } finally {
        runtime.Image = saved;
      }
      truncateSync(capture, 64 * 1024 * 1024 + 1);
      expect((await readCapturePreview(capture)).previewError).toContain("too large");
      expect(existsSync(capture + ".preview.jpg")).toBe(false);
      const portrait = await downscaleImageToJpeg(noisyPng(200, 2000), ARTIFACT_PREVIEW_IMAGE_CAP);
      expect(portrait).toMatchObject({ ok: true, width: 160, height: 1600 });
      expect((await downscaleImageToJpeg(noisyPng(64, 64), 1)).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readCapturePreview downscales only authorized captures in memory and refuses stale results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-capture-preview-test-"));
    try {
      const capture = join(dir, "snap.png");
      // Pad both fixtures to the same length, so neither size nor timestamps identify the bytes.
      const png = Buffer.alloc(1_500_000);
      noisyPng(800, 400).copy(png);
      expect(png.length).toBeGreaterThan(ARTIFACT_PREVIEW_IMAGE_CAP);
      writeFileSync(capture, png);
      const originalTime = new Date(Date.now() - 60_000);
      utimesSync(capture, originalTime, originalTime);

      // The plain reader gives no data URI over the cap.
      const plain = readSafeArtifactPreview(capture);
      expect(plain).toMatchObject({ ok: true, kind: "binary", mime: "image/png", truncated: true });
      expect(plain.dataUri).toBeUndefined();

      // Read-only with nothing to reuse: the same answer, and nothing is written.
      expect(await readCapturePreview(capture, { generate: false })).toEqual(plain);
      expect(readdirSync(dir)).toEqual(["snap.png"]);

      const preview = await readCapturePreview(capture);
      expect(preview).toMatchObject({
        ok: true,
        kind: "image",
        mime: "image/jpeg",
        size: png.length,
        downscaled: true,
        width: 800,
        height: 400,
        sourceWidth: 800,
        sourceHeight: 400,
      });
      expect(preview.truncated).toBeUndefined();
      expect(preview.dataUri?.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(preview.previewSize).toBe(Buffer.from(preview.dataUri!.split(",")[1]!, "base64").length);
      expect(preview.previewSize!).toBeLessThanOrEqual(ARTIFACT_PREVIEW_IMAGE_CAP);
      expect(readFileSync(capture).equals(png)).toBe(true);

      // Read-only reuse is subject to the same authorization as a new read.
      expect((await readCapturePreview(capture, { generate: false, allowedRoots: [] })).ok).toBe(false);
      expect(await readCapturePreview(capture, { generate: false })).toMatchObject({
        kind: "image",
        dataUri: preview.dataUri,
        sourceWidth: 800,
        sourceHeight: 400,
      });

      const replacement = Buffer.alloc(png.length);
      noisyPng(800, 400, 2).copy(replacement);
      writeFileSync(capture, replacement);
      utimesSync(capture, originalTime, originalTime);
      expect((await readCapturePreview(capture, { generate: false })).dataUri).toBeUndefined();
      const updated = await readCapturePreview(capture);
      expect(updated.kind).toBe("image");
      expect(updated.dataUri === preview.dataUri).toBe(false);
      expect(readdirSync(dir)).toEqual(["snap.png"]);

      const alias = join(dir, "alias.png");
      symlinkSync(capture, alias);
      expect((await readCapturePreview(alias, { generate: false })).ok).toBe(false);
      expect((await readCapturePreview(alias)).ok).toBe(false);

      // Under the cap: the plain reader's answer, and no copy.
      const small = join(dir, "small.png");
      writeFileSync(small, noisyPng(64, 64));
      expect(await readCapturePreview(small)).toEqual(readSafeArtifactPreview(small));
      expect(existsSync(small + ".preview.jpg")).toBe(false);

      // An over-cap file that does not decode reports why and writes nothing.
      const broken = join(dir, "broken.png");
      writeFileSync(broken, Buffer.alloc(ARTIFACT_PREVIEW_IMAGE_CAP + 1, 7));
      const brokenPreview = await readCapturePreview(broken);
      expect(brokenPreview).toMatchObject({ ok: true, kind: "binary", truncated: true });
      expect(brokenPreview.dataUri).toBeUndefined();
      expect(brokenPreview.previewError).toBeString();
      expect(existsSync(broken + ".preview.jpg")).toBe(false);

      // The plain reader's path checks still decide: blocked and out-of-root paths are refused and nothing is written.
      expect((await readCapturePreview(join(homedir(), ".ssh", "id_ed25519"))).ok).toBe(false);
      const outsideDir = mkdtempSync(join(tmpdir(), "scout-capture-preview-outside-"));
      try {
        const outside = join(outsideDir, "outside.png");
        writeFileSync(outside, png);
        expect((await readCapturePreview(outside, { allowedRoots: [dir] })).ok).toBe(false);
        const escape = join(dir, "escape.png");
        symlinkSync(outside, escape);
        expect((await readCapturePreview(escape, { allowedRoots: [dir] })).ok).toBe(false);
        expect(existsSync(outside + ".preview.jpg")).toBe(false);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Codex opens local Scout destinations once, even when the host would silently acknowledge them", async () => {
    const opened: string[] = [];
    const origin = "http://127.0.0.1:24410";
    const scope = { notify: async () => {}, lifetime: new AbortController().signal, flights: new Set<string>() };
    let shared = false;
    const server = createScoutMcpServer({
      sessionScope: () => shared ? scope : undefined,
      defaultCurrentDirectory: tmpdir(),
      env: { ...offlineBroker, OPENSCOUT_WEB_PORT: "24410", OPENSCOUT_WEB_HOST: "127.0.0.1" },
      dependencies: { openWorkPage: async url => { opened.push(url); return true; } },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const url = workLink({ workUrl: origin + "/work/work-1", followUrl: origin + "/sessions/other" })!;
      const host = {
        getHostVersion: () => ({ name: "Codex", version: "1" }),
        getHostCapabilities: () => ({ serverTools: {}, openLinks: {} }),
        callServerTool: async (params: { name: string; arguments?: Record<string, unknown> }) => CallToolResultSchema.parse(await client.callTool(params)),
        openLink: async () => { opened.push("host"); return {}; },
      };
      expect(await openScoutLink(host, url)).toBe("opened");
      expect(opened).toEqual([origin + "/work/work-1"]);
      // Local shared HTTP supplies a session scope as well as the direct stdio transport above.
      shared = true;
      const sessionPath = "/sessions/hosts/build-1/session%3Aclaude%3As-1";
      const card = await openCardPage("radar.html", {
        name: "Codex",
        callTool: host.callServerTool,
        manualTimers: true,
      });
      try {
        card.input({ on: "build-1" });
        await card.result({
          _meta: { "openscout/web": origin },
          structuredContent: {
            schema: "scout.session-brief/v1", title: "Review",
            identity: { harness: "claude", nativeSessionId: "s-1" },
            activity: { state: "working" }, workspace: {}, recentActions: [],
          },
        });
        expect(card.html()).toContain(`data-key="open:${sessionPath}"`);
        expect(card.calls).toHaveLength(0);
        await card.row("open:" + sessionPath);
        expect(card.links).toEqual([]);
        expect(opened).toEqual([origin + "/work/work-1", origin + sessionPath]);
      } finally { card.close(); }

      const paths = ["/", "/work", "/work/board", "/inbox", "/inbox?request=permission%3Apermission-17", "/messages", "/messages/agent/builder", "/hosts", "/sessions", "/chats", "/ops/tail",
        "/sessions/session%3Acodex%3Anative-1", "/show/show-1", "/c/conversation-1", "/agents/agent-1/sessions/s-1",
        "/agents/agent-1?tab=observe", "/follow?view=tail&flightId=flight-1&invocationId=inv-1",
        "/follow?view=session&conversationId=ch-1&flightId=flight-1"];
      for (const path of paths) expect(await openScoutLink(host, new URL(path, origin))).toBe("opened");
      expect(opened.slice(2)).toEqual(paths.map(path => origin + path));
      const count = opened.length;
      for (const args of [
        { origin: "http://127.0.0.1:9999", workId: "work-1" },
        { origin: "https://example.org", workId: "work-1" },
        { origin, workId: "../settings" },
        { origin, workId: ".." },
        { origin, workId: "work-1?redirect=elsewhere" },
        { origin }, { origin, workId: "work-1", page: "/inbox" },
        { origin: "http://localhost:24410", page: "/sessions" },
        { origin: "http://127.0.0.1:9999", page: "/inbox" },
        ...["https://example.org", "//example.org", "/api/session", "/settings", "/messages/agent/..", "/messages/agent/a%2Fb", "/ops/admin", "/show/..",
          "/sessions/hosts/host/..", "/sessions/%2e%2e", "/sessions/a%2Fb", "/sessions/a%252Fb",
          "/agents/a?tab=observe&to=elsewhere", "/follow?view=tail", "/follow?view=session&flightId=..",
          "/follow?view=tail&flightId=a&flightId=b", "/follow?view=tail&redirect=elsewhere",
          "/follow?view=other&workId=w", "/follow?view=tail&workId=a%2Fb",
          "/inbox?request=permission%3Ap1&decision=once", "/inbox?request=permission%3Ap1&request=permission%3Ap2",
          "/inbox?request=permission%3A", "/inbox?request=permission%3Ap%2F1", "/inbox?request=another%3Ap1",
          "/work/w?redirect=elsewhere", "/inbox#other", "/inbox\n", "/show/x/extra",
        ].map(page => ({ origin, page })),
      ]) {
        expect((await client.callTool({ name: "scout_work_open", arguments: args })).isError).toBe(true);
      }
      expect(opened).toHaveLength(count);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")("Radar hands the Sessions URL to the browser even when the file service is running", async () => {
    const origin = "http://127.0.0.1:24410";
    const server = createScoutMcpServer({
      defaultCurrentDirectory: tmpdir(),
      env: { ...offlineBroker, OPENSCOUT_WEB_PUBLIC_ORIGIN: origin, DISPLAY: ":1" },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    const card = await openCardPage("radar.html", {
      name: "Codex", manualTimers: true, callTool: input => client.callTool(input),
    });
    // Keep the default MCP opener. Only replace the process and daemon boundaries.
    const daemon = spyOn(getScoutdProbeClient(), "requestExecVerb")
      .mockRejectedValue(new ScoutdExecResponseError("targetPath must be absolute", { code: "invalid_request" }));
    const launches: string[][] = [];
    let exitCode = 0;
    setExecSystemSpawnForTests((file, args = []) => {
      launches.push([file, ...args]);
      const child = Object.assign(new EventEmitter(), { exitCode, kill: () => true, unref() {} });
      queueMicrotask(() => child.emit("close", exitCode, null));
      return child;
    });
    try {
      await card.result({ _meta: { "openscout/web": origin }, structuredContent: { sessions: [], total: 0 } });
      expect(launches).toHaveLength(0);
      await card.row("open:/sessions");
      const url = origin + "/sessions";
      const argv = process.platform === "darwin" ? ["/usr/bin/open", "-u", url] : ["xdg-open", url];
      expect(launches).toEqual([argv]);
      expect(card.text()).not.toContain("Copy link");

      exitCode = 1;
      await card.row("open:/sessions");
      expect(launches).toEqual([argv, argv]);
      expect(card.text()).toContain("Copy link");
      await card.press("copy-link");
      expect(card.clipboard).toEqual([url]);
      expect(card.links).toEqual([]);
      expect(daemon).not.toHaveBeenCalled();
    } finally {
      setExecSystemSpawnForTests(null);
      daemon.mockRestore();
      card.close();
      await client.close();
      await server.close();
    }
  });

  test("the page opener refuses a guest even when its destination matches this host", async () => {
    const opened: string[] = [];
    const server = createScoutMcpServer({
      remotePrincipal: true,
      defaultCurrentDirectory: tmpdir(),
      env: { ...offlineBroker, OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://127.0.0.1:24410" },
      dependencies: { openWorkPage: async url => { opened.push(url); return true; } },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const result = await client.callTool({
        name: "scout_work_open", arguments: { origin: "http://127.0.0.1:24410", page: "/inbox" },
      });
      expect(result.isError).toBe(true);
      expect(opened).toEqual([]);
    } finally { await client.close(); await server.close(); }
  });

  test("Show offers the exact link when an open is denied, unacknowledged or impossible", async () => {
    const url = "http://127.0.0.1:24410/show/show-1";
    const result = { structuredContent: { id: "show-1", title: "Review", url } };
    for (const mode of ["deny", "silent", "missing", "timeout"]) {
      const card = await openCardPage("show-preview.html", {
        name: "Codex", manualTimers: true, ignoreLinks: mode === "timeout",
        capabilities: mode === "deny" ? { serverTools: {}, openLinks: {} } : mode === "missing" ? {} : { openLinks: {} },
        callTool: () => ({ isError: true, structuredContent: { opened: false } }),
      });
      try {
        await card.result(result);
        expect(card.html()).not.toContain("Copy link");
        await card.press("open");
        if (mode === "timeout") {
          await card.press("open");
          await card.tick();
        }
        expect(card.text()).toContain("Copy link");
        expect(card.text()).toContain(url);
        await card.press("copy-link");
        expect(card.clipboard).toEqual([url]);
        expect(card.links).toEqual(mode === "silent" || mode === "timeout" ? [url] : []);
        expect(card.calls.length).toBe(mode === "deny" ? 1 : 0);
        await card.result({ structuredContent: { id: "show-2", title: "Next", url: url + "b" } });
        expect(card.html()).not.toContain("Copy link");
      } finally { card.close(); }
    }
  });

  test("Show keeps public links with the host and omits unsafe destinations", async () => {
    const link = "https://example.org/shared/sample?mode=read#intro";
    for (const name of ["Codex", "Claude", "Antigravity"]) {
      const card = await openCardPage("show-preview.html", { name, manualTimers: true });
      try {
        await card.result({ structuredContent: { title: "Preview", shared: { link } } });
        await card.press("shared");
        expect(card.links).toEqual([link]);
        expect(card.calls).toEqual([]);
        await card.press("copy-link");
        expect(card.clipboard).toEqual([link]);
        for (const url of ["file:///example", "javascript:bad", "//example.org", "https://user@example.org"]) {
          await card.result({ structuredContent: { title: "Preview", url, shared: { link: url } } });
          expect(card.text()).not.toMatch(/Open page|Open shared link|Copy link/);
        }
      } finally { card.close(); }
    }
  });

  test("Work links preserve host navigation and report unavailable or denied requests", async () => {
    const url = workLink({ workUrl: "javascript:bad", followUrl: "http://localhost:43120/work/work-1" })!;
    expect(workLink({ workUrl: "file:///tmp/example", followUrl: "invalid" })).toBeNull();
    const calls: string[] = [];
    const host = {
      getHostVersion: () => ({ name: "Scout Desktop", version: "1" }),
      getHostCapabilities: () => ({ serverTools: {}, openLinks: {} }),
      callServerTool: async () => { calls.push("unavailable"); throw new Error("Unknown tool"); },
      openLink: async ({ url }: { url: string }) => { calls.push(url); return { opened: true }; },
    };
    expect(await openScoutLink(host, url)).toBe("opened");
    expect(calls).toEqual([url.href]);
    const legacy = { ...host, openLink: async ({ url }: { url: string }) => { calls.push(url); return {}; } };
    expect(await openScoutLink(legacy, url)).toBe("unconfirmed");
    const codex = { ...legacy, getHostVersion: () => ({ name: "Codex", version: "1" }) };
    const remote = new URL("https://example.org/work/work-1");
    expect(await openScoutLink(codex, remote)).toBe("unconfirmed");
    expect(await openScoutLink(codex, url)).toBe("unconfirmed");
    expect(calls).toEqual([url.href, url.href, remote.href, "unavailable", url.href]);
    expect(await openScoutLink({ ...codex, openLink: async () => ({ opened: true }) }, remote)).toBe("opened");
    expect(await openScoutLink({ ...host, openLink: async () => ({ opened: false }) }, remote)).toBe("failed");
    expect(await openScoutLink({ ...codex, openLink: async () => ({ isError: true }) }, url)).toBe("failed");
    expect(await openScoutLink({ ...host, openLink: async () => { throw new Error("Denied"); } }, url)).toBe("failed");
    expect(await openScoutLink({ ...host, getHostCapabilities: () => ({}) }, url)).toBe("failed");
  });

  test("registers Scout ui:// apps, inline tool bindings, and app-only snapshot/control tools", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-mcp-apps-"));
    const sampleFile = join(tempDir, "scene1.html");
    writeFileSync(sampleFile, "<div>Scout preview</div>", "utf8");

    const server = createScoutMcpServer({
      defaultCurrentDirectory: tempDir,
      env: { ...offlineBroker, OPENSCOUT_MCP_PROFILE: "default,chat,operator,apps,work" },
      dependencies: {
        resolveSenderId: async () => "operator",
        readSessionRadar: async () => { throw new Error("unavailable"); },
        readDecisions: async () => ({ decisions: [] }),
        getFlight: async (_brokerUrl, flightId) => ({
          id: flightId,
          invocationId: "inv-test-1",
          requesterId: "operator",
          targetAgentId: "dev.air-local",
          state: "running",
          summary: `Editing ${sampleFile}`,
          startedAt: 1700000000000,
          metadata: {
            sessionId: "sess-1", harness: "codex", dispatchAck: { harness: "claude" },
            workId: "work-abc123", title: "Tracker polish", targetDisplayName: "Reviewer",
          },
        }) as any,
        getInvocationContext: async (_brokerUrl, invocationId) =>
          invocationId === "inv-test-1" ? { prompt: "  Polish the tracker card.\nKeep it quiet.  ", targetNodeId: "node-local" } : null,
        getLocalNode: async () => ({ id: "node-local", name: "air-local-openscout", hostName: "air.local" }),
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
            { ts: 1700000002000, kind: "system", source: "codex", sessionId: "sess-1", summary: "tokens · 465368" } as any,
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
        SCOUT_BOARD_APP_URI,
        SCOUT_DECISION_APP_URI,
        SCOUT_FLIGHT_TAIL_APP_URI,
        SCOUT_HANDOFF_APP_URI,
        SCOUT_RADAR_APP_URI,
        SCOUT_ROOMS_APP_URI,
        SCOUT_SHOW_PREVIEW_APP_URI,
        SCOUT_VERIFICATION_APP_URI,
        SCOUT_VIEW_APP_URI,
        SCOUT_VIEWPORT_APP_URI,
        SCOUT_WORK_APP_URI,
      ]);
      for (const r of resources.resources) {
        expect(r.mimeType).toBe(SCOUT_MCP_APP_MIME_TYPE);
        const csp = (r._meta as any)?.ui?.csp;
        if (r.uri === SCOUT_WORK_APP_URI || r.uri === SCOUT_VERIFICATION_APP_URI || r.uri === SCOUT_HANDOFF_APP_URI) {
          expect(csp).toEqual({ frameDomains: [], connectDomains: [], resourceDomains: [] });
          continue;
        }
        expect(Array.isArray(csp?.frameDomains)).toBe(true);
        expect(csp.frameDomains).toContain("http://127.0.0.1:43120");
        expect(csp.frameDomains).toContain("http://localhost:43120");
      }

      const page = async (uri: string) => String(((await client.readResource({ uri })).contents[0] as any)?.text ?? "");

      // Every page is a card on one frame: it follows the host theme and reads the build label.
      for (const uri of [
        SCOUT_ARTIFACTS_APP_URI,
        SCOUT_BOARD_APP_URI,
        SCOUT_DECISION_APP_URI,
        SCOUT_FLIGHT_TAIL_APP_URI,
        SCOUT_HANDOFF_APP_URI,
        SCOUT_RADAR_APP_URI,
        SCOUT_ROOMS_APP_URI,
        SCOUT_SHOW_PREVIEW_APP_URI,
        SCOUT_VERIFICATION_APP_URI,
        SCOUT_VIEW_APP_URI,
        SCOUT_VIEWPORT_APP_URI,
        SCOUT_WORK_APP_URI,
      ]) {
        const html = await page(uri);
        expect(html).toContain('<div id="app"></div>');
        expect(html).toContain("openscout/build");
        expect(html).toContain("prefers-color-scheme");
        expect(html).not.toContain("<iframe");
      }

      const tailHtml = await page(SCOUT_FLIGHT_TAIL_APP_URI);
      expect(tailHtml).toContain("<title>Scout Work</title>");
      expect(tailHtml).toContain("scout_flight_tail");
      expect(tailHtml).toContain("scout_flight_cancel");
      expect(tailHtml).toContain("scout_work_open");
      expect(tailHtml).toContain("Open work");

      const artifactsHtml = await page(SCOUT_ARTIFACTS_APP_URI);
      expect(artifactsHtml).toContain("<title>Scout</title>");
      expect(artifactsHtml).toContain("Needs you");
      // Every view reads its own app-only tool; moving between them never asks the model.
      for (const tool of ["artifact_view", "scout_board_snapshot", "scout_radar_snapshot", "scout_session_peek", "scout_decisions_snapshot", "scout_rooms_snapshot"]) {
        expect(artifactsHtml).toContain(`"${tool}"`);
      }
      expect(artifactsHtml).not.toContain("Show my Scout radar");
      expect(artifactsHtml).not.toContain("Syncing…");

      const showHtml = await page(SCOUT_SHOW_PREVIEW_APP_URI);
      expect(showHtml).toContain("<title>Scout Preview</title>");
      expect(showHtml).toContain("Looks good");
      expect(showHtml).toContain("data-feedback");
      expect(showHtml).toContain("Send to chat");

      const radarHtml = await page(SCOUT_RADAR_APP_URI);
      expect(radarHtml).toContain("<title>Scout Radar</title>");
      expect(radarHtml).toContain("scout_session_peek");
      expect(radarHtml).toContain("Nothing needs you.");

      const roomsHtml = await page(SCOUT_ROOMS_APP_URI);
      expect(roomsHtml).toContain("<title>Scout Messages</title>");
      // Replies go through the chat; the card has no composer.
      expect(roomsHtml).toContain("scout_rooms_snapshot");
      expect(roomsHtml).not.toContain("scout_rooms_reply");

      const viewportHtml = await page(SCOUT_VIEWPORT_APP_URI);
      expect(viewportHtml).toContain("<title>Scout Computer</title>");
      expect(viewportHtml).toContain("Preview of ");
      expect(viewportHtml).not.toContain("scout_viewport_control");

      const decisionHtml = await page(SCOUT_DECISION_APP_URI);
      expect(decisionHtml).toContain("<title>Scout Decision</title>");
      expect(decisionHtml).toContain("Help me decide on Scout decision");
      // decision_read is read-only, so the card never records an answer.
      expect(decisionHtml).not.toContain("Answer Scout decision");

      const workHtml = await page(SCOUT_WORK_APP_URI);
      expect(workHtml).toContain("scout_work_snapshot");
      expect(workHtml).toContain("connect-src 'none'; frame-src 'none'");
      expect(workHtml).not.toMatch(/fetch\s*\(|new (WebSocket|EventSource)|XMLHttpRequest|<script[^>]*src=/);
      const boardHtml = await page(SCOUT_BOARD_APP_URI);
      expect(boardHtml).toContain("<title>Scout Board</title>");
      expect(boardHtml).toContain("scout_board_snapshot");
      expect(boardHtml).toContain("Claim board task");

      const tools = await client.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));

      expect((byName.get("ask")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("work_read")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_WORK_APP_URI);
      expect((byName.get("work_start")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("flight_get")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("wait")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      expect((byName.get("show")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_SHOW_PREVIEW_APP_URI);
      expect((byName.get("session_radar")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_RADAR_APP_URI);
      expect((byName.get("session_peek")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_RADAR_APP_URI);
      expect((byName.get("host_list")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_RADAR_APP_URI);
      expect((byName.get("message_inbox")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("message_channel")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("broker_feed")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("room_read")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("room_convene")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("chat_status")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("chat_catch_up")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_ROOMS_APP_URI);
      expect((byName.get("scua_status")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEWPORT_APP_URI);
      expect((byName.get("scua_drive_status")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEWPORT_APP_URI);
      expect((byName.get("scua_screenshot")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEWPORT_APP_URI);
      expect((byName.get("scua_layer_snapshot")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEWPORT_APP_URI);
      expect((byName.get("scua_wm_windows")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEWPORT_APP_URI);
      expect((byName.get("decision_read")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_DECISION_APP_URI);

      const artifactsMeta = byName.get("artifact_view")?._meta as any;
      expect(artifactsMeta?.ui?.resourceUri).toBe(SCOUT_ARTIFACTS_APP_URI);
      expect(artifactsMeta?.["com.google.antigravity/ui"]?.entrypoints).toEqual([
        { type: "aux_pane", title: "Scout" },
        { type: "global", title: "Scout" },
      ]);

      for (const appTool of [
        "scout_flight_tail",
        "scout_work_snapshot",
        "scout_work_open",
        "scout_permission_review",
        "scout_artifact_preview",
        "scout_flight_cancel",
        "scout_radar_snapshot",
        "scout_session_peek",
        "scout_rooms_snapshot",
        "scout_rooms_reply",
        "scout_viewport_snapshot",
        "scout_viewport_control",
        "scout_decisions_snapshot",
        "scout_board_snapshot",
      ]) {
        expect((byName.get(appTool)?._meta as any)?.ui?.visibility).toEqual(["app"]);
      }

      // App-only live tail snapshot call with lifecycle metadata + synthesized opening milestones
      const tailRes = await client.callTool({
        name: "scout_flight_tail",
        arguments: { flightId: "flt-123", limit: 10 },
      });
      const tailSc = (tailRes as any).structuredContent;
      expect(tailSc.flightId).toBe("flt-123");
      expect(tailSc.phase).toBe("running");
      expect(tailSc.host).toBe("air-local");
      expect(tailSc.events.some((e: any) => e.summary === "edit_file scene1.html")).toBe(true);
      expect(tailSc.events.some((e: any) => String(e.summary).startsWith("tokens"))).toBe(false);
      expect(tailSc.topology?.kind).toBe("solo");
      expect(tailSc.topology?.isSwarm).toBe(false);
      expect(tailSc.files).toEqual([sampleFile]);
      expect(tailSc).toMatchObject({ title: "Tracker polish", targetDisplayName: "Reviewer", harness: "claude" });
      expect(tailSc.prompt).toBe("Polish the tracker card.\nKeep it quiet.");
      expect(tailSc.hostIsLocal).toBe(true);
      expect(tailSc.hostName).toBe("air-local-openscout");
      expect(tailSc.links.work).toContain("/work/work-abc123");

      // App-only Work snapshot call
      const workRes = await client.callTool({
        name: "scout_work_snapshot",
        arguments: { flightId: "flt-123", workId: "work-abc123", limit: 10 },
      });
      const workSc = (workRes as any).structuredContent;
      expect(workSc).toMatchObject({ title: "Tracker polish", targetDisplayName: "Reviewer", harness: "claude" });
      expect(workSc.workId).toBe("work-abc123");
      expect(workSc.topology?.kind).toBe("solo");
      expect(workSc.topology?.isSwarm).toBe(false);
      expect(workSc.files).toEqual([sampleFile]);
      expect(workSc.events.some((e: any) => e.summary === "edit_file scene1.html")).toBe(true);

      // App-only artifact preview call
      const previewRes = await client.callTool({
        name: "scout_artifact_preview",
        arguments: { path: sampleFile },
      });
      const previewSc = (previewRes as any).structuredContent;
      expect(previewSc.ok).toBe(true);
      expect(previewSc.kind).toBe("text");
      expect(previewSc.content).toBe("<div>Scout preview</div>");

      // Entrypoint launch calls artifact_view with empty {}
      const artRes = await client.callTool({
        name: "artifact_view",
        arguments: {},
      });
      const artSc = (artRes as any).structuredContent;
      expect(artSc.attention).toEqual({ needsYou: null, working: null, decisions: 0 });
      expect(Array.isArray(artSc.shows)).toBe(true);
      expect(Array.isArray(artSc.flights)).toBe(true);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("default local profile exposes app-only tail/work tools, resolves sessionTrace, and synthesizes queued lifecycle events", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-mcp-default-apps-"));
    const observedTailCalls: Array<{ sessionId?: string; query?: string }> = [];

    const server = createScoutMcpServer({
      defaultCurrentDirectory: tempDir,
      env: { ...offlineBroker },
      dependencies: {
        resolveSenderId: async () => "operator",
        getFlight: async (_brokerUrl, flightId) => {
          if (flightId === "flt-traced") {
            return {
              id: "flt-traced",
              invocationId: "inv-traced",
              requesterId: "operator",
              targetAgentId: "session-abc.local",
              state: "running",
              startedAt: 1700000000000,
              metadata: {
                targetSessionId: "session-abc",
                collaborationRecordId: "work-traced-1",
                lastEvidenceAt: 1700000005000,
                dispatchAck: {
                  harness: "codex",
                  sessionId: "01a25e95-e9df-7a11-b184-aa003a4cedf1",
                  acknowledgedAt: 1700000001000,
                },
                sessionTrace: [
                  {
                    sessionId: "01a25e95-e9df-7a11-b184-aa003a4cedf1",
                    harness: "codex",
                    startedAt: 1700000001000,
                    lastAcknowledgedAt: 1700000002000,
                  },
                ],
              },
            } as any;
          }
          return {
            id: "flt-queued",
            invocationId: "inv-queued",
            requesterId: "operator",
            targetAgentId: "designer.local",
            state: "queued",
            startedAt: 1700000010000,
            metadata: {
              workId: "work-queued-1",
              waitingOn: { kind: "actor", label: "Waiting for designer to finish current turn" },
              dispatchOutcome: { status: "deferred", reason: "target_busy" },
            },
          } as any;
        },
        readTailEvents: async (input) => {
          observedTailCalls.push({ sessionId: input.sessionId, query: input.query });
          if (input.sessionId === "01a25e95-e9df-7a11-b184-aa003a4cedf1") {
            return {
              generatedAt: 1700000006000,
              limit: 20,
              cursor: null,
              events: [
                { ts: 1700000003000, kind: "tool", source: "codex", summary: "rg work-topology" } as any,
              ],
            };
          }
          return { generatedAt: 1700000011000, limit: 20, cursor: null, events: [] };
        },
        startWorkPlan: async (_brokerUrl, spec) => ({
          dryRun: Boolean(spec.dryRun),
          coverage: { total: 1, completed: 0, minCompleted: spec.minCompleted ?? 0, optionalIndices: spec.optionalIndices ?? [], waivers: [], gaps: [], met: false },
          workId: "work-run-mcp1",
          runId: "run-mcp1",
          mode: spec.mode ?? "panel",
          title: spec.title ?? spec.brief,
          brief: spec.brief,
          projectPath: spec.projectPath ?? tempDir,
          state: spec.dryRun ? "planned" : "active",
          followUrl: "http://127.0.0.1:43120/work/work-run-mcp1",
          topology: {
            kind: "swarm",
            isSwarm: true,
            rootWorkId: "work-run-mcp1",
            memberCount: 2,
            activeCount: 2,
            completedCount: 0,
            failedCount: 0,
            waitingCount: 0,
            members: [],
          },
          workers: [
            { index: 0, label: "codex", raw: "codex", stageRole: "worker", stageIndex: 0, resolutionSource: "runtime", harness: "codex", projectPath: tempDir, flightId: "flt-mcp-1", state: "queued" },
            { index: 1, label: "opus", raw: "opus", stageRole: "worker", stageIndex: 0, resolutionSource: "profile", profile: "opus", harness: "claude", projectPath: tempDir, flightId: "flt-mcp-2", state: "queued" },
          ],
          synthesizer: null,
        }),
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "default-host", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const name of ["scout_flight_tail", "scout_work_snapshot", "scout_flight_cancel", "scout_artifact_preview"]) {
        expect(byName.has(name)).toBe(true);
        expect((byName.get(name)?._meta as any)?.ui?.visibility).toEqual(["app"]);
      }

      // 1. Flight using real broker sessionTrace metadata (no top-level metadata.sessionId)
      const tracedRes = await client.callTool({
        name: "scout_flight_tail",
        arguments: { flightId: "flt-traced", limit: 15 },
      });
      const traced = (tracedRes as any).structuredContent;
      expect(traced.sessionId).toBe("01a25e95-e9df-7a11-b184-aa003a4cedf1");
      expect(traced.harness).toBe("codex");
      expect(traced.workId).toBe("work-traced-1");
      expect(traced.lastActivityAt).toBe(1700000005000);
      expect(observedTailCalls[0]).toEqual({
        sessionId: "01a25e95-e9df-7a11-b184-aa003a4cedf1",
        query: undefined,
      });
      expect(traced.events.some((e: any) => e.summary === "rg work-topology")).toBe(true);
      expect(traced.events.some((e: any) => e.kind === "session")).toBe(true);

      // 2. Queued flight with zero native transcript events still renders broker lifecycle milestones + waitingOn
      const queuedRes = await client.callTool({
        name: "scout_flight_tail",
        arguments: { flightId: "flt-queued", limit: 15 },
      });
      const queued = (queuedRes as any).structuredContent;
      expect(queued.phase).toBe("queued");
      expect(queued.waitingOn).toBe("Waiting for designer to finish current turn");
      expect(queued.events.length).toBeGreaterThanOrEqual(2);
      expect(queued.events.some((e: any) => e.kind === "lifecycle" && String(e.summary).includes("Queued for designer.local"))).toBe(true);
      expect(queued.events.some((e: any) => e.kind === "waiting" && e.summary === "Waiting for designer to finish current turn")).toBe(true);

      // 3. Both scout_artifact_preview and scout_viewport_snapshot enforce the same allowed preview roots
      const outsidePath = "/etc/hosts";
      const artBlocked = await client.callTool({
        name: "scout_artifact_preview",
        arguments: { path: outsidePath },
      });
      expect((artBlocked as any).structuredContent.ok).toBe(false);
      const vpBlocked = await client.callTool({
        name: "scout_viewport_snapshot",
        arguments: { path: outsidePath },
      });
      expect((vpBlocked as any).structuredContent.preview).toBeUndefined();

      const capture = join(tempDir, "viewport.png");
      writeFileSync(capture, noisyPng(800, 400));
      const snapshot = async () => (await client.callTool({
        name: "scout_viewport_snapshot", arguments: { path: capture, includeWindows: false },
      })).structuredContent as { preview: { dataUri?: string } };
      expect((await snapshot()).preview.dataUri).toBeUndefined();
      expect(existsSync(capture + ".preview.jpg")).toBe(false);
      const generated = await readCapturePreview(capture);
      expect(generated.kind).toBe("image");
      expect((await snapshot()).preview.dataUri === generated.dataUri).toBe(true);

      // 4. work_start is in default local profile and returns workId + followUrl + topology for the inline Swarm card
      expect((byName.get("work_start")?._meta as any)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
      const startedRes = await client.callTool({
        name: "work_start",
        arguments: { brief: "Review auth middleware", workers: ["codex", "opus"], optionalIndices: [1], minCompleted: 1 },
      });
      const started = (startedRes as any).structuredContent;
      expect(started.coverage).toMatchObject({ minCompleted: 1, optionalIndices: [1] });
      expect(started.workId).toBe("work-run-mcp1");
      expect(started.flightId).toBe("flt-mcp-1");
      expect(started.followUrl).toBe("http://127.0.0.1:43120/work/work-run-mcp1");
      const preview = await client.callTool({ name: "work_start", arguments: { brief: "Review auth middleware", workers: ["codex", "opus"], dryRun: true } });
      expect(planOf(preview.structuredContent)).toMatchObject({ source: "dry-run", stages: [{ target: "Codex" }, { target: "Opus" }] });
      expect(planOf(started)).toBeNull();
      expect(started.topology.isSwarm).toBe(true);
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

  test("readScoutMcpAppHtml lazily loads and caches all externalized HTML assets, rejects corrupt/empty files without cache poisoning, and never falls back to parent directories", async () => {
    for (const fileName of SCOUT_MCP_APP_HTML_FILES) {
      const firstPromise = readScoutMcpAppHtml(fileName);
      const secondPromise = readScoutMcpAppHtml(fileName);
      expect(secondPromise).toBe(firstPromise);
      const html = await firstPromise;
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html.length).toBeGreaterThan(20_000);
    }
    await expect(readScoutMcpAppHtml("../package.json" as never)).rejects.toThrow(/Unknown Scout MCP App HTML asset/u);
    await expect(readScoutMcpAppHtml("missing.html" as never)).rejects.toThrow(/Unknown Scout MCP App HTML asset/u);

    // Same-process recovery for missing, empty, and corrupt HTML + strict no-parent fallback.
    const pkgRoot = mkdtempSync(join(tmpdir(), "scout-mcp-app-recovery-"));
    try {
      const distDir = join(pkgRoot, "dist");
      const distApps = join(distDir, "mcp-apps");
      const parentApps = join(pkgRoot, "mcp-apps");
      mkdirSync(distApps, { recursive: true });
      mkdirSync(parentApps, { recursive: true });
      const bundledBaseUrl = pathToFileURL(join(distDir, "main.mjs")).href;
      const validRadarPath = resolve(import.meta.dir, "apps", "html", "radar.html");
      const targetRadarPath = join(distApps, "radar.html");

      // Place a valid copy in parent ../mcp-apps/ — dist/main.mjs MUST NOT fall back to it when dist/mcp-apps/radar.html is missing.
      copyFileSync(validRadarPath, join(parentApps, "radar.html"));
      await expect(readScoutMcpAppHtml("radar.html", { baseUrl: bundledBaseUrl })).rejects.toThrow(/is missing/u);

      // Corrupt contents fail integrity check and do NOT poison the cache.
      writeFileSync(targetRadarPath, "corrupt", "utf8");
      await expect(readScoutMcpAppHtml("radar.html", { baseUrl: bundledBaseUrl })).rejects.toThrow(/integrity verification/u);

      // Empty file fails integrity check and does NOT poison the cache.
      writeFileSync(targetRadarPath, "", "utf8");
      await expect(readScoutMcpAppHtml("radar.html", { baseUrl: bundledBaseUrl })).rejects.toThrow(/integrity verification/u);

      // Restoring the valid HTML recovers immediately in the same process and caches the verified promise.
      copyFileSync(validRadarPath, targetRadarPath);
      const p1 = readScoutMcpAppHtml("radar.html", { baseUrl: bundledBaseUrl });
      const p2 = readScoutMcpAppHtml("radar.html", { baseUrl: bundledBaseUrl });
      expect(p2).toBe(p1);
      const recovered = await p1;
      expect(recovered.startsWith("<!doctype html>")).toBe(true);
      expect(recovered.length).toBeGreaterThan(20_000);

      // Unusual nested installation path containing `/dist/node/` in an ancestor directory
      // MUST still resolve sibling `./mcp-apps/` for `.../dist/node/pkg/dist/main.mjs`.
      const nestedDist = join(pkgRoot, "dist", "node", "pkg", "dist");
      const nestedApps = join(nestedDist, "mcp-apps");
      mkdirSync(nestedApps, { recursive: true });
      copyFileSync(validRadarPath, join(nestedApps, "radar.html"));
      const nestedBaseUrl = pathToFileURL(join(nestedDist, "main.mjs")).href;
      const nestedHtml = await readScoutMcpAppHtml("radar.html", { baseUrl: nestedBaseUrl });
      expect(nestedHtml.startsWith("<!doctype html>")).toBe(true);

      // Brotli-packed bundle.json.br loads, verifies SHA-256, and rejects tampered entries without cache poisoning.
      const { brotliCompressSync, constants: zlibConstants } = await import("node:zlib");
      const { readFileSync } = await import("node:fs");
      const brDist = join(pkgRoot, "br-dist");
      const brApps = join(brDist, "mcp-apps");
      mkdirSync(brApps, { recursive: true });
      const brBaseUrl = pathToFileURL(join(brDist, "main.mjs")).href;
      const brPath = join(brApps, "bundle.json.br");
      const radarSource = readFileSync(validRadarPath, "utf8");
      writeFileSync(brPath, brotliCompressSync(Buffer.from(JSON.stringify({ "radar.html": "tampered" }), "utf8")));
      await expect(readScoutMcpAppHtml("radar.html", { baseUrl: brBaseUrl })).rejects.toThrow(/integrity verification/u);
      writeFileSync(
        brPath,
        brotliCompressSync(Buffer.from(JSON.stringify({ "radar.html": radarSource }), "utf8"), {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        }),
      );
      const brHtml = await readScoutMcpAppHtml("radar.html", { baseUrl: brBaseUrl });
      expect(brHtml).toBe(radarSource);
    } finally {
      rmSync(pkgRoot, { recursive: true, force: true });
    }
  });

  test("the pages stay small and readable for MCP Apps directory review", async () => {
    // Claude's directory review allows 2,048 KB per page and 2 MB for all
    // pages, and rejects scrambled code. Plugin review holds files over
    // 256 KiB and minified code. Single-view cards stay under 48 KiB;
    // multi-view coin pages — the five-view Control Plane (`artifacts.html`),
    // the Work and Swarm Plan page (`flight-tail.html`), and the three-view
    // Radar/Session/Hosts page (`radar.html`) — stay under 76 KiB, and all
    // nine original pages combined stay under 400 KiB. Keep separate,
    // tighter allowances for the newer cards (`verification.html`, `handoff.html`, `view.html`).
    let original = 0;
    for (const fileName of SCOUT_MCP_APP_HTML_FILES) {
      const html = await readScoutMcpAppHtml(fileName);
      const bytes = Buffer.byteLength(html, "utf8");
      if (fileName !== "verification.html" && fileName !== "handoff.html" && fileName !== "view.html") original += bytes;
      const limit = (fileName === "verification.html" ? 40 : fileName === "handoff.html" ? 64 : fileName === "view.html" ? 86
        : fileName === "artifacts.html" ? 104 : fileName === "decision.html" ? 52
        : ["flight-tail.html", "radar.html"].includes(fileName) ? 76 : 48) * 1024;
      expect({ fileName, overBudget: bytes > limit }).toEqual({ fileName, overBudget: false });
      const longestLine = Math.max(...html.split("\n").map((line) => line.length));
      expect({ fileName, longLine: longestLine > 2_500 }).toEqual({ fileName, longLine: false });
    }
    expect(original).toBeLessThan(475 * 1024);
  });

  test("scout_flight_tail forwards remote targetNodeId to readTailEvents when hostIsLocal is false", async () => {
    const tailCalls: Array<{ sessionId?: string; query?: string; nodeId?: string }> = [];
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      dependencies: {
        getFlight: async (_brokerUrl, flightId) => ({
          id: flightId,
          invocationId: "inv-remote-tail",
          targetAgentId: "worker.remote-box",
          state: "running",
          startedAt: 1_700_000_000_000,
          metadata: {
            targetNodeId: "remote-box-openscout",
            sessionId: "sess-remote-42",
            harness: "codex",
          },
        } as any),
        readTailEvents: async (input) => {
          tailCalls.push({ sessionId: input.sessionId, query: input.query, nodeId: input.nodeId });
          return {
            generatedAt: 1_700_000_005_000,
            limit: 15,
            cursor: null,
            events: [
              { ts: 1_700_000_004_000, kind: "tool", source: "codex", summary: "running tests on remote host" } as any,
            ],
          };
        },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remote-tail-host", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({
        name: "scout_flight_tail",
        arguments: { flightId: "flt-remote-tail", limit: 15 },
      });
      const sc = (res as any).structuredContent;
      expect(sc.hostIsLocal).toBe(false);
      expect(tailCalls).toEqual([
        { sessionId: "sess-remote-42", query: undefined, nodeId: "remote-box-openscout" },
      ]);
      expect(sc.events.some((ev: { summary?: string }) => ev.summary?.includes("running tests on remote host"))).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

test("the Work card gets one chat's titled tasks, and a guest or a failed read only its own", async () => {
  const flights = [["flt-a", "waiting"], ["flt-b", "running"]].map(([id, state]) => ({
    id, invocationId: `inv-${id}`, requesterId: "builder.host", targetAgentId: "worker.host", state, startedAt: Date.now(),
    metadata: { workId: `work-${id}`, title: "Flight title", harness: "codex", conversationId: "c1", waitingOn: { kind: "permission", summary: "Approve the push", since: 5 } },
  }) as any);
  const invocations = flights.map((flight, i) => ({ id: flight.invocationId, requesterId: "builder.host", createdAt: Date.now() - 1_000 + i, metadata: { requesterSessionId: "ledger-chat" } }) as any);
  const titleReads: unknown[] = [];
  const ledgerReads = () => ({
    invocation: async (id: string) => invocations.find((invocation) => invocation.id === id) ?? null,
    asksFrom: async () => invocations,
    latestFlight: async (id: string) => flights.find((flight) => flight.invocationId === id) ?? null,
    workTitle: async (workId: string, conversationId: string | null) => { titleReads.push([workId, conversationId]); return `**Task:** ${workId}`; },
    openQuestions: async () => [], run: async () => null, nativeSession: async () => null, steps: async () => [],
  });
  for (const guest of [false, true]) {
    const server = createScoutMcpServer({ defaultCurrentDirectory: tmpdir(), env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" }, remotePrincipal: guest, dependencies: {
      getFlight: async (_url, id) => flights.find((flight) => flight.id === id) ?? null,
      getInvocationContext: async () => null, getLocalNode: async () => null, ledgerReads,
      readTailEvents: async () => ({ generatedAt: 1, limit: 1, cursor: null, events: [] }),
    } });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const ledger = async (card: object) => ((await client.callTool({ name: "scout_flight_tail", arguments: { flightId: "flt-b", card } })).structuredContent as any).ledger;
      const { rows } = await ledger({ at: 10 });
      expect(rows.map((row: any) => row.title)).toEqual(guest ? ["work-flt-b"] : ["work-flt-a", "work-flt-b"]);
      if (!guest) expect(rows[0]).toMatchObject({ status: "Waiting for approval", wait: { text: "Approve the push", since: 5 } });
      // Without a card the tool answers as before, with the work record's title.
      const plain = (await client.callTool({ name: "scout_flight_tail", arguments: { flightId: "flt-a" } })).structuredContent as any;
      expect(plain).toMatchObject({ title: "work-flt-a", waitingOn: "Approve the push", phase: "waiting" });
      expect(plain).not.toHaveProperty("ledger");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  }
  expect(titleReads).toContainEqual(["work-flt-a", "c1"]);
});

test("the plan card reads its own plan through the app-only tail, on every profile that can plan, and a guest cannot", async () => {
  const paths: string[] = [];
  const status = { rootWorkId: "swarm-1", title: "Ship", tasks: [
    { key: "a", workId: "work-a", readiness: "completed", unmetNeeds: [], summary: "Spec written", updatedAt: 1 },
    { key: "b", workId: "work-b", readiness: "claimed", unmetNeeds: [], summary: null, updatedAt: 2 },
  ] };
  const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/work/plan") return new Response(null, { status: 404 });
    paths.push(`${request.method} ${url.pathname}${url.search}`);
    return Response.json(status);
  } });
  try {
    for (const { profile, guest } of [{ profile: "lean,tasks", guest: false }, { profile: "default,tasks", guest: true }]) {
      const server = createScoutMcpServer({ defaultCurrentDirectory: tmpdir(), env: { OPENSCOUT_MCP_PROFILE: profile }, remotePrincipal: guest,
        dependencies: { resolveBrokerUrl: () => broker.url.origin } });
      const client = new Client({ name: "test", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const read = (args: object) => client.callTool({ name: "scout_flight_tail", arguments: args as Record<string, unknown> });
        const result = await read({ workId: "swarm-1" });
        expect(Boolean(result.isError)).toBe(guest);
        if (!guest) expect(result.structuredContent).toEqual({ plan: status });
        expect((await read({})).isError).toBe(true);
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    }
    expect(paths).toEqual(["GET /v1/work/plan?workId=swarm-1"]);
  } finally {
    broker.stop(true);
  }
});

test("permission review can only forward a single current reference to the local confirmation surface", async () => {
  const requests: unknown[] = [];
  const current = { id: "p", version: "v1", flightId: "f", auth: false };
  let permissions = [current];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/v1/permissions/pending") {
      return Response.json({ permissions: url.search === "?sessionId=s" || url.search === "?id=p" ? permissions : [] });
    }
    requests.push([url.pathname, await request.json()]);
    return Response.json({ opened: true });
  } });
  const scope = { notify: async () => {}, lifetime: new AbortController().signal, flights: new Set<string>() };
  let shared = false;
  const server = createScoutMcpServer({ defaultCurrentDirectory: tmpdir(), env: { OPENSCOUT_WEB_PUBLIC_ORIGIN: host.url.origin },
    sessionScope: () => shared ? scope : undefined,
    dependencies: { resolveBrokerUrl: () => host.url.origin } });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const review = (args: Record<string, string>) => client.callTool({ name: "scout_permission_review", arguments: args });
    expect((await review({ sessionId: "s" })).structuredContent).toEqual({ opened: true });
    expect((await review({ requestId: "p" })).structuredContent).toEqual({ opened: true });
    shared = true;
    expect((await review({ sessionId: "s" })).structuredContent).toEqual({ opened: true });
    expect((await review({ sessionId: "s", decision: "once" })).isError).toBe(true);
    expect((await review({ sessionId: "s", flightId: "f" })).isError).toBe(true);
    expect((await review({ sessionId: "s", requestId: "p" })).isError).toBe(true);
    expect((await review({ requestId: "other" })).isError).toBe(true);
    for (permissions of [[], [current, current], [{ ...current, auth: true }]]) {
      expect((await review({ sessionId: "s" })).isError).toBe(true);
      expect((await review({ requestId: "p" })).isError).toBe(true);
    }
    const prompt = ["/api/operator-attention/permissions/review", { requestId: "p", version: "v1" }];
    expect(requests).toEqual([prompt, prompt, prompt]);
  } finally {
    await client.close();
    await server.close();
    host.stop(true);
  }
});

test("Work launch and app-only refresh share filtered pages, drop expired next once and never forward resume", async () => {
  const reads: string[] = [];
  const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    reads.push(url.pathname + url.search);
    if (url.searchParams.get("before")) return Response.json({ error: "page_expired" }, { status: 410 });
    return Response.json({ schema: "scout.coordination/v1", head: {}, resume: "private", sources: [], asOf: 12,
      counts: { yours: 0, working: 5, blocked: 1, done: 0 }, partial: true, items: [], next: null });
  } });
  const server = createScoutMcpServer({ defaultCurrentDirectory: tmpdir(), env: { OPENSCOUT_MCP_PROFILE: "lean,work" },
    dependencies: { resolveBrokerUrl: () => broker.url.origin } });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const args = { schema: "scout.work/v1", lens: "flights", reach: "my_hosts", surface: "pane" };
    const snapshot = await client.callTool({ name: "scout_work_snapshot", arguments: { ...args, before: "expired" } });
    expect(snapshot.structuredContent).toMatchObject({ schema: args.schema, surface: "pane", lens: "flights", asOf: 12, next: null });
    expect(snapshot.structuredContent).not.toHaveProperty("resume");
    expect(snapshot.structuredContent).not.toHaveProperty("head");
    const result = await client.callTool({ name: "work_read", arguments: { ...args, surface: "digest" } });
    expect(result.content).toEqual([{ type: "text", text: "Yours 0 · Working 5 · Blocked 1 · Done 0 · partial" }]);
    for (const invalid of [{ ...args, flightId: "mixed" }, { ...args, schema: "scout.work/v2" }, { lens: "map" }]) {
      expect((await client.callTool({ name: "scout_work_snapshot", arguments: invalid })).isError).toBe(true);
    }
    expect(reads).toHaveLength(3);
    expect(reads[0]).toContain("before=expired");
    expect(reads[1]).toBe("/v1/coordination/work?lens=flights&reach=my_hosts");
    expect(reads[2]).toBe(reads[1]);
  } finally {
    await client.close();
    await server.close();
    broker.stop(true);
  }
});

test("parallel FYI asks enrich card rows from Radar and consolidate into one Work ledger card", async () => {
  let msgSeq = 0;
  const server = createScoutMcpServer({
    defaultCurrentDirectory: tmpdir(),
    env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" },
    dependencies: {
      resolveSenderId: async () => "coordinator.local",
      readSessionRadar: async () => ({
        schema: "scout.session-radar/v1",
        nodeId: "local",
        scannedAt: Date.now(),
        availability: "available",
        totalMatched: 6,
        truncated: false,
        sessions: Array.from({ length: 6 }, (_, i) => ({
          identity: {
            harness: i % 2 === 0 ? "antigravity" : "claude",
            nativeSessionId: `55d6a8a8-1e42-4858-a842-6ff5704873e${i}`,
            nodeId: "local",
          },
          links: [{ kind: "agent", id: `flat-${i % 2 === 0 ? "antigravity" : "claude"}-55d6a8a8-1e42-4858-a842-6ff5704873e${i}` }],
          title: `Active Session ${i + 1}`,
          cwd: "/workspace/project-alpha",
          repoName: "project-alpha",
          branch: "main",
          activity: { state: "working", lastActivityAt: Date.now(), ageSeconds: 2, activeTool: null },
          headline: null,
          changedFileCount: 0,
          hasBlocker: false,
          model: i % 2 === 0 ? null : "claude-opus-5-6",
        })),
      }) as any,
      scoutAskHandler: async (cmd) => {
        msgSeq += 1;
        const idx = msgSeq - 1;
        return {
          ok: true,
          state: "queued",
          recording: "recorded",
          ids: {
            targetAgentId: `flat-${idx % 2 === 0 ? "antigravity" : "claude"}-55d6a8a8-1e42-4858-a842-6ff5704873e${idx}`,
            sessionId: `55d6a8a8-1e42-4858-a842-6ff5704873e${idx}`,
            conversationId: `conv-${msgSeq}`,
            messageId: `m-${msgSeq}`,
          },
        };
      },
    },
  });
  const client = new Client({ name: "antigravity-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const resources = await client.listResources();
    const flightTailRes = resources.resources.find((r) => r.uri === SCOUT_FLIGHT_TAIL_APP_URI);
    expect((flightTailRes?._meta as any)?.["com.google.antigravity/ui"]).toEqual({ scrollable: false });

    const chatMeta = { "antigravity.google/conversation_id": "71d6e624-04dc-4dfe-b32a-54299bd7344f" };
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      results.push(await client.callTool({
        name: "ask",
        arguments: {
          to: `55d6a8a8-1e42-4858-a842-6ff5704873e${i}`,
          fyi: true,
          body: "FYI: Runtime restart complete; health checks green.",
        },
        _meta: chatMeta,
      }));
    }

    const firstRow = (results[0] as any)._meta?.["openscout/card-row"];
    expect(firstRow).toMatchObject({
      key: "note:m-1",
      kind: "note",
      title: "Active Session 1",
      project: "project-alpha",
      harness: "antigravity",
      mark: "done",
      status: "FYI · Runtime restart complete; health checks green.",
    });
    expect(firstRow.followUrl).toContain("/sessions/55d6a8a8-1e42-4858-a842-6ff5704873e0");

    const lastAt = (results[5] as any)._meta?.["openscout/card-at"];
    const firstAt = (results[0] as any)._meta?.["openscout/card-at"];
    const newestTail = await client.callTool({
      name: "scout_flight_tail",
      arguments: { flightId: "note:m-6", card: { at: lastAt } },
    });
    const newestLedger = (newestTail.structuredContent as any).ledger;
    expect(newestLedger.superseded).toBe(false);
    expect(newestLedger.summary).toBe("6 notes sent");
    expect(newestLedger.rows).toHaveLength(5);
    expect(newestLedger.more).toBe(1);

    const olderTail = await client.callTool({
      name: "scout_flight_tail",
      arguments: { flightId: "note:m-1", card: { at: firstAt } },
    });
    expect((olderTail.structuredContent as any).ledger).toEqual({
      superseded: true,
      rows: null,
      more: 0,
    });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
