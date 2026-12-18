import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VercelBoardConnectionStatus } from "@openscout/protocol";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { LocalBoardStoreTransport } from "./local-transport.js";
import { BoardStoreProviderError, BoardStoreProviderService } from "./service.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-board-store-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  cleanups.push(() => db.close?.());
  return db;
}

function fakeConnection(overrides: Partial<VercelBoardConnectionStatus> & { id: string; transport: "protocol" | "vercel_api"; url: string }): VercelBoardConnectionStatus {
  return {
    id: overrides.id,
    url: overrides.url,
    transport: overrides.transport,
    principal: "user:operator",
    profile: "scout",
    channels: ["general"],
    custodianNodeId: "node-1",
    nodeId: "node-1",
    state: "following",
    verified: true,
    cursors: [],
    mirror: [],
    custody: { active: 0, blocked: 0, lost: 0 },
    outbox: { pending: 0, unknown: 0, failed: 0 },
    syncChannels: [],
    dispatcher: { enabled: true, channels: [] },
    roomRouter: { subscribedThreads: 0, pendingBursts: 0, recentWakes: [] },
    ...overrides,
  };
}

describe("BoardStoreProviderService", () => {
  test("defaults to local embedded SQLite store with target-free post, task, claim, settle, and audit-free presence", async () => {
    const db = createDb();
    const stateDirectory = createTempDir();
    const service = new BoardStoreProviderService({
      nodeId: "node-primary",
      operatorPrincipal: "person:operator",
      database: db,
      stateDirectory,
      localAgents: () => [
        { id: "agent-codex", handle: "codex" },
        { id: "session-abc12345-xyz9", handle: "session-abc12345-xyz9" },
      ],
    });

    const status = await service.status();
    expect(status.active).toBe("local");
    expect(status.transport).toBe("local");
    expect(status.reachable).toBe(true);
    expect(status.providers.map((p) => p.provider)).toEqual(["local", "cloud", "vercel"]);

    const posted = await service.postMessage({ text: "Target-free message on default channel" });
    expect(posted.provider).toBe("local");
    expect(posted.message.channel).toBe("general");

    const created = await service.createTask({ text: "Ship Share-bound grant tests" });
    expect(created.task.task?.state).toBe("ready");

    const claimed = await service.claimTask({ taskId: created.task.id, profile: "builder" });
    expect(claimed.claim.epoch).toBe(1);
    expect(claimed.task.task?.state).toBe("claimed");

    const settled = await service.settleTask({
      taskId: created.task.id,
      outcome: "completed",
      epoch: claimed.claim.epoch,
      token: claimed.claim.token,
      result: "Verified locally",
      profile: "builder",
    });
    expect(settled.task.task?.state).toBe("completed");
    expect(settled.task.task?.result).toBe("Verified locally");

    const presence = await service.presence();
    expect(presence.auditRowsWritten).toBe(0);
    expect(presence.listeners[0]?.agents).toEqual(["codex"]);
  });

  test("switches cleanly between local, cloud, and vercel data store providers and persists selection", async () => {
    const localDb = createDb();
    const cloudDb = createDb();
    const vercelDb = createDb();
    const stateDirectory = createTempDir();

    const cloudTransport = new LocalBoardStoreTransport({ database: cloudDb, principal: "cloud:operator" });
    const vercelTransport = new LocalBoardStoreTransport({ database: vercelDb, principal: "vercel:operator" });

    const remoteBoards = {
      status: async () => [
        fakeConnection({ id: "cloud-1", transport: "protocol", url: "https://board.example.test/api/board" }),
        fakeConnection({ id: "vercel-1", transport: "vercel_api", url: "vercel://team-1/scout" }),
      ],
      transportFor: (id: string) => (id === "cloud-1" ? cloudTransport : id === "vercel-1" ? vercelTransport : undefined),
    };

    const service = new BoardStoreProviderService({
      nodeId: "node-primary",
      operatorPrincipal: "person:operator",
      database: localDb,
      stateDirectory,
      remoteBoards,
    });

    const cloudStatus = await service.setProvider({ provider: "cloud", defaultChannel: "collab" });
    expect(cloudStatus.active).toBe("cloud");
    expect(cloudStatus.connectionId).toBe("cloud-1");
    expect(cloudStatus.defaultChannel).toBe("collab");

    const cloudPost = await service.postMessage({ text: "Stored in Scout Cloud provider" });
    expect(cloudPost.provider).toBe("cloud");
    expect(cloudPost.message.by?.principal).toBe("cloud:operator");

    const vercelStatus = await service.setProvider({ provider: "vercel" });
    expect(vercelStatus.active).toBe("vercel");
    expect(vercelStatus.connectionId).toBe("vercel-1");

    const vercelPost = await service.postMessage({ text: "Stored in Vercel Board provider" });
    expect(vercelPost.provider).toBe("vercel");
    expect(vercelPost.message.by?.principal).toBe("vercel:operator");

    // Persistence across fresh instance restart.
    const restarted = new BoardStoreProviderService({
      nodeId: "node-primary",
      operatorPrincipal: "person:operator",
      database: localDb,
      stateDirectory,
      remoteBoards,
    });
    const afterRestart = await restarted.status();
    expect(afterRestart.active).toBe("vercel");
    expect(afterRestart.defaultChannel).toBe("collab");
  });

  test("refuses switching to an unconfigured cloud or vercel provider with a clear 400 error", async () => {
    const db = createDb();
    const stateDirectory = createTempDir();
    const service = new BoardStoreProviderService({
      nodeId: "node-primary",
      operatorPrincipal: "person:operator",
      database: db,
      stateDirectory,
    });

    let caught: unknown;
    try {
      await service.setProvider({ provider: "vercel" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BoardStoreProviderError);
    expect((caught as BoardStoreProviderError).status).toBe(400);
    expect((caught as BoardStoreProviderError).code).toBe("board_provider_not_configured");
  });
});

test("a missing explicit connection cannot select a different board", async () => {
  const other = new LocalBoardStoreTransport({ database: createDb(), principal: "cloud:other" });
  const service = new BoardStoreProviderService({
    nodeId: "node-test",
    operatorPrincipal: "person:operator",
    database: createDb(),
    stateDirectory: createTempDir(),
    remoteBoards: {
      status: async () => [
        fakeConnection({ id: "different", transport: "protocol", url: "https://board.example.test/api/board" }),
      ],
      transportFor: (id) => id === "different" ? other : undefined,
    },
  });
  for (const connectionId of ["missing", ""]) {
    await expect(service.setProvider({ provider: "cloud", connectionId }))
      .rejects.toMatchObject({ status: 400, code: "board_provider_not_configured" });
  }
  expect((await service.status()).active).toBe("local");
  expect((await service.setProvider({ provider: "cloud" })).connectionId).toBe("different");
});

test("a configured board that disappears blocks writes instead of moving them to another board", async () => {
  const boards = new Map(["chosen", "different"].map((id) =>
    [id, new LocalBoardStoreTransport({ database: createDb(), principal: `cloud:${id}` })] as const));
  let connected = ["chosen", "different"];
  const service = new BoardStoreProviderService({
    nodeId: "node-test",
    operatorPrincipal: "person:operator",
    database: createDb(),
    stateDirectory: createTempDir(),
    remoteBoards: {
      status: async () => connected.map((id) =>
        fakeConnection({ id, transport: "protocol", url: `https://${id}.example.test/api/board` })),
      transportFor: (id) => connected.includes(id) ? boards.get(id) : undefined,
    },
  });
  await service.setProvider({ provider: "cloud", connectionId: "chosen" });

  connected = ["different"];
  await expect(service.postMessage({ text: "For the chosen board only" }))
    .rejects.toMatchObject({ status: 503, code: "board_provider_not_configured" });
  const status = await service.status();
  expect(status).toMatchObject({ active: "cloud", connectionId: null, reachable: false });
  expect(status.detail).toContain('"chosen"');
  await boards.get("different")!.ensureChannel("general");
  expect((await boards.get("different")!.channelMessages({ channel: "general" })).messages).toEqual([]);

  connected = ["chosen", "different"];
  expect((await service.postMessage({ text: "Back" })).message.by?.principal).toBe("cloud:chosen");
});
