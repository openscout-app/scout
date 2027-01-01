import { describe, expect, test } from "bun:test";
import { SessionRegistryError } from "@openscout/agent-sessions";

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testTempDir } from "../../../../../../runtime/src/test-support/temp-directory.ts";

import type { Bridge } from "./bridge.ts";
import { readTranscriptReplay, REPLAY_BYTES } from "../../../mobile/transcript-page.ts";
import { bridgeRouter } from "./router.ts";
import { revokeArtifactPresentation } from "./artifact-presentation.ts";

function createBridgeStub() {
  const replayCalls: string[] = [];
  const currentSeqCalls: string[] = [];
  const oldestBufferedSeqCalls: string[] = [];

  const bridge = {
    getSessionSummaries() {
      return [
        {
          sessionId: "older-session",
          name: "Older",
          adapterType: "codex",
          status: "active",
          turnCount: 1,
          currentTurnStatus: null,
          startedAt: 100,
          lastActivityAt: 100,
        },
        {
          sessionId: "latest-session",
          name: "Latest",
          adapterType: "codex",
          status: "active",
          turnCount: 2,
          currentTurnStatus: null,
          startedAt: 200,
          lastActivityAt: 200,
        },
      ];
    },
    listSessions() {
      return [{ sessionId: "older-session" }, { sessionId: "latest-session" }];
    },
    replay(sessionId: string, afterSeq: number) {
      replayCalls.push(sessionId);
      return [{ seq: afterSeq + 1, event: { event: `replay:${sessionId}` }, timestamp: 1_000 }] as const;
    },
    currentSeq(sessionId: string) {
      currentSeqCalls.push(sessionId);
      return sessionId === "latest-session" ? 42 : 7;
    },
    oldestBufferedSeq(sessionId: string) {
      oldestBufferedSeqCalls.push(sessionId);
      return sessionId === "latest-session" ? 9 : 3;
    },
  } as unknown as Bridge;

  return {
    bridge,
    replayCalls,
    currentSeqCalls,
    oldestBufferedSeqCalls,
  };
}

function createCaller(
  bridge: Bridge,
  context: {
    deviceId?: string;
    secureTransport?: boolean;
    trustedPeer?: boolean;
    peerScope?: "full" | "browser";
    reconnectRoom?: string;
    relayUrls?: string[];
  } = {},
) {
  return bridgeRouter.createCaller({
    bridge,
    cwd: "/tmp/openscout",
    deviceId: context.deviceId,
    secureTransport: context.secureTransport,
    trustedPeer: context.trustedPeer,
    peerScope: context.peerScope,
    reconnectRoom: context.reconnectRoom,
    relayUrls: context.relayUrls,
  });
}

function restoreEnvironment(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describe("bridgeRouter sync compatibility", () => {
  test("turnInterrupt preserves the turn guard and maps stale state to conflict", async () => {
    const calls: string[][] = [];
    const bridge = { interrupt: (sessionId: string) => calls.push([sessionId]),
      interruptTurn: (sessionId: string, turnId: string) => {
        if (turnId === "stale") throw new SessionRegistryError("CONFLICT", "Stale turn");
        calls.push([sessionId, turnId]);
      } } as unknown as Bridge;
    const caller = createCaller(bridge);
    expect(await caller.turnInterrupt({ sessionId: "session", turnId: "current" })).toEqual({ ok: true });
    await expect(caller.turnInterrupt({ sessionId: "session", turnId: "stale" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller.turnInterrupt({ sessionId: "session", turnId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(calls).toEqual([["session", "current"]]);
    await caller.turnInterrupt({ sessionId: "session" });
    expect(calls).toEqual([["session", "current"], ["session"]]);
  });

  test("mobile.artifactPresent scopes a relative host artifact to the session workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "openscout-artifact-router-"));
    writeFileSync(join(root, "index.html"), '<img src="shot.png">');
    writeFileSync(join(root, "shot.png"), "fake-png");
    const bridge = {
      getSessionSnapshot(sessionId: string) {
        return sessionId === "session-1"
          ? {
              session: {
                id: sessionId,
                name: "Studio",
                adapterType: "codex",
                status: "active",
                cwd: root,
              },
              turns: [],
            }
          : null;
      },
    } as unknown as Bridge;

    try {
      await expect(createCaller(bridge).mobile.artifactPresent({
        sessionId: "session-1",
        sourcePath: ".",
      })).rejects.toThrow("trusted paired device");

      const grant = await createCaller(bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
      }).mobile.artifactPresent({
        sessionId: "session-1",
        sourcePath: ".",
        title: "Studio rendition",
      });
      expect(grant.title).toBe("Studio rendition");
      expect(grant.path).toContain(`/present/${grant.id}/index.html`);
      expect(grant.port).toBeGreaterThan(0);
      revokeArtifactPresentation(grant.id);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mobile.endpoints requires the protected encrypted trusted mobile transport", async () => {
    const stub = createBridgeStub();

    await expect(createCaller(stub.bridge).mobile.endpoints()).rejects.toThrow(
      "Endpoint discovery requires an encrypted trusted mobile transport",
    );
  });

  test("mobile.endpoints returns current service coordinates on the protected transport", async () => {
    const previousHome = process.env.OPENSCOUT_HOME;
    const previousBrokerHost = process.env.OPENSCOUT_BROKER_HOST;
    const previousRtcPort = process.env.SCOUT_RTC_PORT;
    const previousWebEntry = process.env.OPENSCOUT_WEB_SERVER_ENTRY;
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = "";
    const previousFetch = globalThis.fetch;
    process.env.OPENSCOUT_HOME = testTempDir("openscout-router-test-");
    delete process.env.OPENSCOUT_BROKER_HOST;
    process.env.SCOUT_RTC_PORT = "18090";
    globalThis.fetch = (async () => {
      throw new Error("voice leg unavailable");
    }) as typeof fetch;
    try {
      const stub = createBridgeStub();

      const result = await createCaller(stub.bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
        reconnectRoom: "stable-reconnect-room",
        relayUrls: ["wss://relay.example.test"],
      }).mobile.endpoints();

      expect(result.relay.reconnectRoom).toBe("stable-reconnect-room");
      expect(result.endpoints.relayUrls).toEqual(["wss://relay.example.test"]);
      expect(result.version).toBe(1);
      expect(result.protected).toBe(true);
      expect(result.transport.deviceId).toBe("device-1");
      expect(result.ports.broker).toBe(43110);
      expect(result.ports.web).toBe(43120);
      expect(result.ports.pairingBridge).toBe(43130);
      expect(result.endpoints.brokerUrl).toBe("http://127.0.0.1:43110");
      expect(result.endpoints.webUrl).toBeNull();
      expect(result.endpoints.pairingBridgeUrl).toBe("ws://127.0.0.1:43130");
      expect(result.voice).toEqual({
        available: false,
        port: 18090,
        url: null,
        asr: "unknown",
      });
    } finally {
      restoreEnvironment("OPENSCOUT_HOME", previousHome);
      restoreEnvironment("OPENSCOUT_BROKER_HOST", previousBrokerHost);
      restoreEnvironment("SCOUT_RTC_PORT", previousRtcPort);
      restoreEnvironment("OPENSCOUT_WEB_SERVER_ENTRY", previousWebEntry);
      globalThis.fetch = previousFetch;
    }
  });

  test("mobile.endpoints advertises and caches a healthy phone-dialable voice leg", async () => {
    const previousHome = process.env.OPENSCOUT_HOME;
    const previousBrokerHost = process.env.OPENSCOUT_BROKER_HOST;
    const previousHost = process.env.OPENSCOUT_HOST;
    const previousRtcPort = process.env.SCOUT_RTC_PORT;
    const previousFetch = globalThis.fetch;
    process.env.OPENSCOUT_HOME = testTempDir("openscout-router-test-");
    delete process.env.OPENSCOUT_BROKER_HOST;
    process.env.OPENSCOUT_HOST = "192.0.2.10";
    process.env.SCOUT_RTC_PORT = "18091";
    let fetchCalls = 0;
    globalThis.fetch = (async (_input, init) => {
      fetchCalls += 1;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ ok: true, asr: "up" });
    }) as typeof fetch;
    try {
      const stub = createBridgeStub();
      const caller = createCaller(stub.bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
      });

      const first = await caller.mobile.endpoints();
      const second = await caller.mobile.endpoints();

      expect(first.voice).toEqual({
        available: true,
        port: 18091,
        url: "http://192.0.2.10:18091",
        asr: "up",
      });
      expect(second.voice).toEqual(first.voice);
      expect(fetchCalls).toBe(1);
    } finally {
      restoreEnvironment("OPENSCOUT_HOME", previousHome);
      restoreEnvironment("OPENSCOUT_BROKER_HOST", previousBrokerHost);
      restoreEnvironment("OPENSCOUT_HOST", previousHost);
      restoreEnvironment("SCOUT_RTC_PORT", previousRtcPort);
      globalThis.fetch = previousFetch;
    }
  });

  test("mobile.endpoints keeps a reachable loopback voice leg non-dialable", async () => {
    const previousHome = process.env.OPENSCOUT_HOME;
    const previousBrokerHost = process.env.OPENSCOUT_BROKER_HOST;
    const previousHost = process.env.OPENSCOUT_HOST;
    const previousRtcPort = process.env.SCOUT_RTC_PORT;
    const previousFetch = globalThis.fetch;
    process.env.OPENSCOUT_HOME = testTempDir("openscout-router-test-");
    delete process.env.OPENSCOUT_BROKER_HOST;
    process.env.OPENSCOUT_HOST = "127.0.0.1";
    process.env.SCOUT_RTC_PORT = "18092";
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    try {
      const result = await createCaller(createBridgeStub().bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
      }).mobile.endpoints();

      expect(result.voice).toEqual({
        available: false,
        port: 18092,
        url: null,
        asr: "unknown",
      });
    } finally {
      restoreEnvironment("OPENSCOUT_HOME", previousHome);
      restoreEnvironment("OPENSCOUT_BROKER_HOST", previousBrokerHost);
      restoreEnvironment("OPENSCOUT_HOST", previousHost);
      restoreEnvironment("SCOUT_RTC_PORT", previousRtcPort);
      globalThis.fetch = previousFetch;
    }
  });

  test("mobile.endpoints reports ASR down without hiding a reachable voice leg", async () => {
    const previousHome = process.env.OPENSCOUT_HOME;
    const previousBrokerHost = process.env.OPENSCOUT_BROKER_HOST;
    const previousHost = process.env.OPENSCOUT_HOST;
    const previousRtcPort = process.env.SCOUT_RTC_PORT;
    const previousFetch = globalThis.fetch;
    process.env.OPENSCOUT_HOME = testTempDir("openscout-router-test-");
    delete process.env.OPENSCOUT_BROKER_HOST;
    process.env.OPENSCOUT_HOST = "192.0.2.11";
    process.env.SCOUT_RTC_PORT = "18093";
    globalThis.fetch = (async () => Response.json({ ok: true, asr: "down" })) as typeof fetch;
    try {
      const result = await createCaller(createBridgeStub().bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
      }).mobile.endpoints();

      expect(result.voice.available).toBe(true);
      expect(result.voice.asr).toBe("down");
    } finally {
      restoreEnvironment("OPENSCOUT_HOME", previousHome);
      restoreEnvironment("OPENSCOUT_BROKER_HOST", previousBrokerHost);
      restoreEnvironment("OPENSCOUT_HOST", previousHost);
      restoreEnvironment("SCOUT_RTC_PORT", previousRtcPort);
      globalThis.fetch = previousFetch;
    }
  });

  test("mobile.endpoints fails closed when the bounded voice probe times out", async () => {
    const previousHome = process.env.OPENSCOUT_HOME;
    const previousBrokerHost = process.env.OPENSCOUT_BROKER_HOST;
    const previousHost = process.env.OPENSCOUT_HOST;
    const previousRtcPort = process.env.SCOUT_RTC_PORT;
    const previousFetch = globalThis.fetch;
    process.env.OPENSCOUT_HOME = testTempDir("openscout-router-test-");
    delete process.env.OPENSCOUT_BROKER_HOST;
    process.env.OPENSCOUT_HOST = "192.0.2.12";
    process.env.SCOUT_RTC_PORT = "18094";
    globalThis.fetch = (async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("timed out", "TimeoutError");
    }) as typeof fetch;
    try {
      const result = await createCaller(createBridgeStub().bridge, {
        deviceId: "device-1",
        secureTransport: true,
        trustedPeer: true,
      }).mobile.endpoints();

      expect(result.voice).toEqual({
        available: false,
        port: 18094,
        url: null,
        asr: "unknown",
      });
    } finally {
      restoreEnvironment("OPENSCOUT_HOME", previousHome);
      restoreEnvironment("OPENSCOUT_BROKER_HOST", previousBrokerHost);
      restoreEnvironment("OPENSCOUT_HOST", previousHost);
      restoreEnvironment("SCOUT_RTC_PORT", previousRtcPort);
      globalThis.fetch = previousFetch;
    }
  });

  test("sync.status falls back to the most recent session when sessionId is omitted", async () => {
    const stub = createBridgeStub();

    const result = await createCaller(stub.bridge).sync.status();

    expect(result).toEqual({
      currentSeq: 42,
      oldestBufferedSeq: 9,
      sessionCount: 2,
    });
    expect(stub.currentSeqCalls).toEqual(["latest-session"]);
    expect(stub.oldestBufferedSeqCalls).toEqual(["latest-session"]);
  });

  test("sync.status returns empty counters when there are no sessions", async () => {
    const bridge = {
      getSessionSummaries() {
        return [];
      },
      listSessions() {
        return [];
      },
    } as unknown as Bridge;

    const result = await createCaller(bridge).sync.status();

    expect(result).toEqual({
      currentSeq: 0,
      oldestBufferedSeq: 0,
      sessionCount: 0,
    });
  });

  test("sync.replay falls back to the most recent session when sessionId is omitted", async () => {
    const stub = createBridgeStub();

    const result = await createCaller(stub.bridge).sync.replay({ lastSeq: 11 });

    expect(result.events).toEqual([
      { seq: 12, event: { event: "replay:latest-session" }, timestamp: 1_000 },
    ]);
    expect(stub.replayCalls).toEqual(["latest-session"]);
  });
});


test("mobile endpoints advertise web/voice only when apps explicitly provide them", async () => {
  const root = mkdtempSync(join(tmpdir(), "core-endpoints-"));
  const before = { web: process.env.OPENSCOUT_WEB_SERVER_ENTRY, voice: process.env.SCOUT_RTC_PORT };
  const originalFetch = globalThis.fetch;
  let probes = 0;
  globalThis.fetch = (async () => { probes++; throw Error("no app service"); }) as typeof fetch;
  try {
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = "";
    delete process.env.SCOUT_RTC_PORT;
    const caller = bridgeRouter.createCaller({bridge: createBridgeStub().bridge, cwd: root, deviceId: "phone", secureTransport: true, trustedPeer: true});
    const core = await caller.mobile.endpoints();
    expect(core.endpoints.webUrl).toBeNull();
    expect(core.voice.available).toBe(false);
    expect(probes).toBe(0);
    const entry = join(root, "selected-app.mjs");
    writeFileSync(entry, "export {};", {mode: 0o600});
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = entry;
    const withApp = await caller.mobile.endpoints();
    expect(withApp.endpoints.webUrl).toContain(`:${withApp.ports.web}`);
    expect(probes).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment("OPENSCOUT_WEB_SERVER_ENTRY", before.web);
    restoreEnvironment("SCOUT_RTC_PORT", before.voice);
    rmSync(root, {recursive:true, force:true});
  }
});

describe("pairing transcript pages", () => {
  const message = (content: string) => JSON.stringify({ type: "user", message: { content } });

  test("a mid-turn human prompt appears once between replies with its original line ID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-transcript-"));
    try {
      const path = join(dir, "session.jsonl");
      const history = createCaller(createBridgeStub().bridge).history;
      const timestamp = "2026-11-19T10:20:30Z";
      const attachment = { type: "queued_command", prompt: "Use violet", commandMode: "prompt", origin: { kind: "human" } };
      const row = { type: "attachment", timestamp, attachment, rendered: [{ content: "internal reminder" }] };
      const answer = (content: string) => JSON.stringify({ type: "assistant", message: { content } });
      const lines = [
        answer("Working"), JSON.stringify({ type: "queue-operation", content: attachment.prompt }),
        JSON.stringify({ ...row, isSidechain: true }),
        JSON.stringify({ ...row, attachment: { ...attachment, origin: { kind: "system" } } }),
        JSON.stringify({ ...row, attachment: { ...attachment, commandMode: "bash" } }),
        JSON.stringify(row), answer("Violet"),
      ];
      writeFileSync(path, lines.join("\n"));
      const steps = await history.read({ path, steps: true, limit: 3 });
      expect(steps.lines.map(line => JSON.parse(line)._line)).toEqual([0, 5, 6]);
      const prompt = { type: "user", timestamp, message: { role: "user", content: "Use violet" } };
      expect(JSON.parse(steps.lines[1]!)).toEqual({ ...prompt, _line: 5 });
      const page = await history.read({ path, messages: true, before: 6, limit: 2 });
      expect(page.lines).toEqual([lines[0], JSON.stringify(prompt)]);
      expect((await history.read({ path })).lines).toEqual(lines);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps nonblank cursors and step ids across chunk boundaries, filters and appends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-transcript-"));
    try {
      const path = join(dir, "session.jsonl");
      const history = createCaller(createBridgeStub().bridge).history;
      const first = message("first");
      const tool = JSON.stringify({ type: "user", message: { content: [
        { type: "tool_result", content: "🌊".repeat(80_000) },
      ] } });
      const last = message("last 🦦");
      writeFileSync(path, [first, "", " \t\r", tool, "invalid", last].join("\n"));
      expect(await history.read({ path })).toEqual({ path, lineCount: 4, lines: [first, tool, "invalid", last] });
      const steps = await history.read({ path, steps: true, limit: 2 });
      expect(steps).toMatchObject({ lineCount: 4, start: 1, hasOlder: true });
      expect(steps.lines.map(line => JSON.parse(line)._line)).toEqual([1, 3]);
      expect(steps.lines[0]!.length).toBeLessThan(2_000);
      expect(await history.read({ path, messages: true, limit: 1 })).toMatchObject({
        lines: [last], start: 3, hasOlder: true,
      });
      expect(await history.read({ path, messages: true, before: 3, limit: 1 })).toMatchObject({
        lines: [first], start: 0, hasOlder: false,
      });
      appendFileSync(path, "\n" + message("added") + "\n");
      expect(await history.read({ path, limit: 1 })).toMatchObject({ lineCount: 5, start: 4, lines: [message("added")] });
      expect(await history.read({ path, before: 0 })).toMatchObject({ lines: [], start: 0, hasOlder: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bounds oversized records and replay while preserving access to earlier messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-transcript-"));
    try {
      const path = join(dir, "session.jsonl");
      const history = createCaller(createBridgeStub().bridge).history;
      const first = message("before attachment");
      const last = message("after attachment");
      writeFileSync(path, first + "\n" + "x".repeat(REPLAY_BYTES + 1) + "\n" + last);
      expect(await history.read({ path, limit: 3 })).toMatchObject({
        lineCount: 3, lines: [first, last], skippedOversize: 1, start: 0, hasOlder: false,
      });
      expect(readTranscriptReplay(path, "recent")).toBe(last);
      await expect(history.snapshot({ path, adapterType: "claude-code" })).rejects.toThrow("history.read");
      const large = message("x".repeat(2 * 1024 * 1024));
      writeFileSync(path, [first, large, large].join("\n"));
      expect(await history.read({ path, limit: 3 })).toMatchObject({ start: 2, hasOlder: true });
      expect(await history.read({ path, before: 2 })).toMatchObject({ lines: [first, large], hasOlder: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("browser-scoped device key restrictions", () => {
  test("browser-paired peers are denied all terminal and remote desktop procedures while keeping safe session queries", async () => {
    const stub = createBridgeStub();
    const browser = createCaller(stub.bridge, {
      deviceId: "browser-dev-1",
      secureTransport: true,
      trustedPeer: true,
      peerScope: "browser",
    });

    const deniedCalls: Array<() => Promise<unknown>> = [
      () => browser.mobile.terminalProvision({ sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test" }),
      () => browser.mobile.terminalStatus(),
      () => browser.mobile.terminalHandoffs(),
      () => browser.mobile.terminalSessions(),
      () => browser.mobile.answerTerminalPermission({ itemId: "item-1", version: 1, decision: "approve" }),
      () => browser.mobile.remoteState(),
      () => browser.mobile.remoteType({ text: "ls" }),
      () => browser.mobile.remoteInsertText({ text: "ls" }),
      () => browser.mobile.remoteTrackpad({ event: "click" }),
      () => browser.mobile.remoteScreenFrame(),
      () => browser.mobile.remoteApps(),
      () => browser.mobile.remoteActivateApp({ name: "Finder" }),
      () => browser.mobile.remotePasteImage({ base64: "AAAA", mimeType: "image/png" }),
      () => browser.mobile.remoteDictate({ action: "status" }),
    ];

    for (const call of deniedCalls) {
      await expect(call()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Terminal and remote desktop procedures are not available to browser-paired devices.",
      });
    }

    // Safe non-terminal/non-remote reads remain allowed for browser-paired devices.
    const status = await browser.bridgeStatus();
    expect(status.sessions).toHaveLength(2);
  });
});
