import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AgentEndpoint } from "@openscout/protocol";
import {
  AgentApiDeliverer,
  serveAntigravityAppSocket,
} from "../../../../plugins/shared/sidecars/scout-events/bridge.mjs";
import { wakeLocalHarnessSession } from "../broker-session-wake.js";
import {
  ANTIGRAVITY_APP_LOCATION,
  antigravitySessionLockOwner,
  askAntigravityApp,
  readAntigravityDiskActivity,
} from "../harness-adapter/antigravity-app-socket.js";
import { deliverInPlace, probeInPlace } from "./deliver.js";
import { inPlaceSessionForEndpoint, invokeSessionInPlace } from "./invoke.js";
import { antigravityReplyFromTranscript } from "./reply.js";

const tempDirs: string[] = [];

function makeShortTempDir(prefix: string): string {
  // Keep Unix domain socket paths well under macOS's 103-byte sun_path limit.
  const dir = mkdtempSync(join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity App sidecar socket, steer-first delivery, and lock guard (AC-3, AC-5)", () => {
  test("sidecar socket serves ping, steer-by-default deliver (--as-user), create, and refuses list/lookup state interrogation", async () => {
    const sockDir = makeShortTempDir("agy-sock-");
    const execCalls: Array<{ bin: string; args: string[] }> = [];
    const createdId = "2899582c-71ad-4b6e-8640-a7d046911479";

    const deliverer = new AgentApiDeliverer({
      bin: "/mock/agentapi",
      retryDelaysMs: [],
      exec: async (bin: string, args: string[]) => {
        if (args[0] === "send-message" && args.includes("--as-user") && args.some((a) => a.startsWith("--title"))) {
          const err = new Error("--title cannot be used with --as-user") as Error & { code?: number };
          err.code = 1;
          throw err;
        }
        execCalls.push({ bin, args });
        if (args[0] === "new-conversation") {
          return { stdout: JSON.stringify({ response: { conversationId: createdId } }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const server = await serveAntigravityAppSocket({
      deliverer,
      socketDir: sockDir,
      pid: 7788,
      ppid: 1122,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:51234", ANTIGRAVITY_CSRF_TOKEN: "csrf-test" },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe(
          "http://127.0.0.1:51234/product.v1.ConversationService/CreateConversation",
        );
        const headers = new Headers(init?.headers);
        expect(headers.get("Connect-Protocol-Version")).toBe("1");
        expect(headers.get("x-antigravity-csrf-token")).toBe("csrf-test");
        return new Response(JSON.stringify({ conversation: { id: createdId } }), { status: 200 });
      }) as typeof globalThis.fetch,
    });

    try {
      // Stale socket file in the same directory is pruned automatically
      const stalePath = join(sockDir, "99999.sock");
      writeFileSync(stalePath, "");

      const ping = await askAntigravityApp({ op: "ping" }, { socketDir: sockDir });
      expect(ping).toMatchObject({
        ok: true,
        pid: 7788,
        ppid: 1122,
        hasLsAddress: true,
        hasAgentApi: true,
      });
      expect(existsSync(stalePath)).toBe(false);

      const delivered = await askAntigravityApp(
        {
          op: "deliver",
          sessionId: createdId,
          body: "Steer into the active cloud task",
        },
        { socketDir: sockDir },
      );
      expect(delivered).toEqual({ ok: true, sessionId: createdId });
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]?.args).toEqual([
        "send-message",
        "--as-user",
        createdId,
        "Steer into the active cloud task",
      ]);

      const created = await askAntigravityApp(
        {
          op: "create",
          title: "In-app pairing review",
          model: "pro",
          prompt: "Review this change together",
        },
        { socketDir: sockDir },
      );
      expect(created).toEqual({ ok: true, sessionId: createdId });

      // State interrogation (`list` / `lookup`) is refused by design (v3 law)
      const forbidden = await askAntigravityApp(
        { op: "list" } as unknown as { op: "ping" },
        { socketDir: sockDir },
      );
      expect(forbidden).toMatchObject({ ok: false, code: "unsupported_op" });
    } finally {
      await server.close();
      expect(existsSync(server.path)).toBe(false);
    }
  });

  test("projects lock ownership and disk activity from presence/*.lock and conversation_summaries.db without API calls", async () => {
    const home = makeShortTempDir("agy-home-");
    const sessionId = "5b4663a7-db6b-46ef-9422-ce9051f703d3";
    const rootDir = join(home, ".gemini", "antigravity");
    const presenceDir = join(rootDir, "presence");
    mkdirSync(presenceDir, { recursive: true });
    const lockFile = join(presenceDir, `${sessionId}.lock`);
    writeFileSync(lockFile, "");

    const dbPath = join(rootDir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT,
        updated_at TEXT,
        not_fully_idle INTEGER,
        has_waiting_steps INTEGER
      );
    `);
    db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)",
    ).run(sessionId, "CASCADE_RUN_STATUS_IDLE", "2026-12-27T20:00:00.000Z", 1, 0);
    db.close();

    const lock = await antigravitySessionLockOwner(sessionId, {
      home,
      execLsof: async () => `p31337\nclanguage_server\nn${lockFile}\n`,
    });
    expect(lock).toEqual({
      held: true,
      heldByDesktopApp: true,
      desktopPids: [31337],
      cliPids: [],
      appDataDir: "antigravity",
    });

    // `not_fully_idle = 1` (active child subagent) projects as `busy`
    expect(
      await readAntigravityDiskActivity(sessionId, {
        home,
        waitingDirectory: join(home, "no-waiting"),
      }),
    ).toBe("busy");
  });

  test("steers mid-turn Antigravity App sessions immediately by default, holds only when queueIfBusy is opted in, and parses transcript replies", async () => {
    const sessionId = "2899582c-71ad-4b6e-8640-a7d046911479";
    const deliveredBodies: string[] = [];

    // 1. Mid-turnprobe + deliverInPlace succeeds via antigravity-app
    const deps = {
      antigravityLockOwner: async () => ({
        held: true,
        heldByDesktopApp: true,
        desktopPids: [9001],
        cliPids: [],
        appDataDir: "antigravity",
      }),
      antigravityActivity: async () => "busy" as const,
      askAntigravityApp: async (req: { op: string; body?: string }) => {
        if (req.op === "ping") return { ok: true as const, pid: 9001 };
        deliveredBodies.push(req.body ?? "");
        return { ok: true as const, sessionId };
      },
    };

    const probe = await probeInPlace({ sessionId, harness: "antigravity", requireExactHarness: true }, deps);
    expect(probe).toEqual({
      live: true,
      via: "antigravity-app",
      location: ANTIGRAVITY_APP_LOCATION,
      activity: "busy",
    });

    // 2. invokeSessionInPlace steers immediately while busy (default = steer)
    let explicitReplyText: string | null = null;
    const steerResult = await invokeSessionInPlace(
      {
        sessionId,
        harness: "antigravity",
        label: "air-cloud",
        prompt: "prompt [marker-1]",
        explicitReplyPrompt: "explicit [marker-1]",
        marker: "marker-1",
        wake: false,
      },
      {
        probe: (input) => probeInPlace(input, deps),
        deliver: (input) => deliverInPlace(input, deps),
        openReplyReader: async () => null,
        holderState: async () => ({ live: true, idle: false }),
        explicitReply: async () => {
          const out = explicitReplyText;
          explicitReplyText = "Steered reply received!";
          return out;
        },
        sleep: async () => {},
      },
    );
    expect(deliveredBodies).toEqual(["explicit [marker-1]"]);
    expect(steerResult?.output).toBe("Steered reply received!");
    expect(steerResult?.delivery?.via).toBe("antigravity-app");

    // 3. Opt-in queueIfBusy holds while busy until activity transitions to idle
    let currentActivity: "busy" | "idle" = "busy";
    let pollCount = 0;
    const queuedBodies: string[] = [];
    const queuedDeps = {
      ...deps,
      antigravityActivity: async () => currentActivity,
      askAntigravityApp: async (req: { op: string; body?: string }) => {
        if (req.op === "ping") return { ok: true as const, pid: 9001 };
        queuedBodies.push(req.body ?? "");
        return { ok: true as const, sessionId };
      },
    };
    const queueResult = await invokeSessionInPlace(
      {
        sessionId,
        harness: "antigravity",
        label: "air-cloud",
        prompt: "queued prompt [marker-2]",
        explicitReplyPrompt: "queued explicit [marker-2]",
        marker: "marker-2",
        wake: true,
        queueIfBusy: true,
      },
      {
        probe: (input) => probeInPlace(input, queuedDeps),
        deliver: (input) => deliverInPlace(input, queuedDeps),
        openReplyReader: async () => null,
        holderState: async () => ({ live: true, idle: currentActivity === "idle" }),
        sleep: async () => {
          pollCount += 1;
          if (pollCount >= 2) currentActivity = "idle";
        },
      },
    );
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(queuedBodies).toEqual(["queued prompt [marker-2]"]);
    expect(queueResult?.delivery?.via).toBe("antigravity-app");

    // 4. Transcript reply parsing handles USER_INPUT -> tool calls -> final PLANNER_RESPONSE
    const transcript = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "unrelated earlier prompt" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "earlier answer" }),
      JSON.stringify({ step_index: 3, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Please check [marker-3]" }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        content: "Checking file...",
        tool_calls: [{ name: "read_file", args: {} }],
      }),
      JSON.stringify({ step_index: 5, type: "GENERIC", source: "MODEL", content: "Created At: 2026-12-27T20:00:00Z\nok" }),
      JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", content: "All checks passed cleanly." }),
    ].join("\n");
    expect(antigravityReplyFromTranscript(transcript, "marker-3")).toEqual({
      state: "answered",
      text: "All checks passed cleanly.",
    });
  });

  test("wakeLocalHarnessSession wakes workspace-less Antigravity conversations and blocks headless ACP when Desktop holds presence/<id>.lock", async () => {
    const sessionId = "2899582c-71ad-4b6e-8640-a7d046911479";
    const endpoints: Record<string, AgentEndpoint> = {
      existingAcp: {
        id: "endpoint.flat-antigravity.local.antigravity_acp",
        agentId: `flat-antigravity-${sessionId}`,
        nodeId: "local",
        harness: "antigravity",
        transport: "antigravity_acp",
        state: "idle",
        cwd: "/tmp",
        projectRoot: "/tmp",
        sessionId: `flat-antigravity-${sessionId}`,
        metadata: {
          flatDispatch: true,
          nativeSessionId: sessionId,
          externalSessionId: sessionId,
        },
      },
    };

    // Case A: Pre-existing `antigravity_acp` endpoint, Desktop holds lock, sidecar offline -> fails closed!
    const blockedWake = await wakeLocalHarnessSession(
      {
        nodeId: "local",
        registry: {
          upsertActor: async () => {},
          upsertEndpoint: async (ep) => {
            endpoints[ep.id] = ep;
          },
        },
        snapshotEndpoints: () => endpoints,
        harnessSupportsResume: () => true,
        locate: () => ({
          ok: true,
          session: {
            harness: "antigravity",
            nativeSessionId: sessionId,
            transcriptPath: `/tmp/${sessionId}.db`,
            cwd: null, // workspace-less conversation!
            modifiedAt: Date.now(),
          },
        }),
        antigravityLockOwner: async () => ({
          held: true,
          heldByDesktopApp: true,
          desktopPids: [4242],
          cliPids: [],
          appDataDir: "antigravity",
        }),
        probeInPlace: async () => ({
          live: false,
          code: "not_live",
          antigravityDesktop: true,
        }),
      },
      { nativeSessionId: sessionId, harness: "antigravity" },
    );
    expect(blockedWake.ok).toBe(false);
    if (!blockedWake.ok) {
      expect(blockedWake.reason).toBe("session_live_unbound");
      expect(blockedWake.remediation).toContain("Enable the Scout plugin in Antigravity App");
    }

    // Case B: Desktop holds lock AND sidecar is live -> promotes existing endpoint to `inPlace: true`
    const inPlaceWake = await wakeLocalHarnessSession(
      {
        nodeId: "local",
        registry: {
          upsertActor: async () => {},
          upsertEndpoint: async (ep) => {
            endpoints[ep.id] = ep;
          },
        },
        snapshotEndpoints: () => endpoints,
        harnessSupportsResume: () => true,
        locate: () => ({
          ok: true,
          session: {
            harness: "antigravity",
            nativeSessionId: sessionId,
            transcriptPath: `/tmp/${sessionId}.db`,
            cwd: null,
            modifiedAt: Date.now(),
          },
        }),
        antigravityLockOwner: async () => ({
          held: true,
          heldByDesktopApp: true,
          desktopPids: [4242],
          cliPids: [],
          appDataDir: "antigravity",
        }),
        probeInPlace: async () => ({ live: true }),
      },
      { nativeSessionId: sessionId, harness: "antigravity" },
    );
    expect(inPlaceWake.ok).toBe(true);
    if (inPlaceWake.ok) {
      expect(inPlaceWake.endpoint.metadata?.inPlace).toBe(true);
      expect(inPlaceSessionForEndpoint(inPlaceWake.endpoint)).toEqual({
        sessionId,
        harness: "antigravity",
      });
    }

    // Case C: Cold workspace-less conversation (`cwd: null`, not open in Desktop) -> wakes cleanly with homedir fallback!
    const freshId = "11111111-2222-4333-8444-555555555555";
    const coldWake = await wakeLocalHarnessSession(
      {
        nodeId: "local",
        registry: {
          upsertActor: async () => {},
          upsertEndpoint: async () => {},
        },
        snapshotEndpoints: () => ({}),
        harnessSupportsResume: () => true,
        locate: () => ({
          ok: true,
          session: {
            harness: "antigravity",
            nativeSessionId: freshId,
            transcriptPath: `/tmp/${freshId}.db`,
            cwd: null,
            modifiedAt: Date.now(),
          },
        }),
        antigravityLockOwner: async () => ({
          held: false,
          heldByDesktopApp: false,
          desktopPids: [],
          cliPids: [],
          appDataDir: null,
        }),
      },
      { nativeSessionId: freshId, harness: "antigravity" },
    );
    expect(coldWake.ok).toBe(true);
  });
});
