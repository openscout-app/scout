import { expect, test } from "bun:test";
import type {
  VercelBoardChannelMirrorStatus,
  VercelBoardConnectionStatus,
  VercelBoardMessagesResponse,
  VercelBoardMirroredMessage,
} from "@openscout/protocol";
import {
  formatAllBoardsSummary,
  formatBoardSnapshot,
  localBoardInspectorUrl,
  pickMostRecentlyEngagedBoard,
  rankConnectedBoards,
} from "./board.ts";

function mirror(channel: string, overrides: Partial<VercelBoardChannelMirrorStatus> = {}): VercelBoardChannelMirrorStatus {
  return {
    channel,
    conversationId: `chn-${channel}`,
    state: "mirrored",
    messages: 0,
    lastDeltaAt: 1_000,
    ...overrides,
  };
}

function connection(overrides: Partial<VercelBoardConnectionStatus> = {}): VercelBoardConnectionStatus {
  return {
    id: "general",
    transport: "vercel_api",
    state: "following",
    verified: true,
    url: "https://api.vercel.com/v1/messageboard/boards/General?teamId=team_1",
    principal: "vercel:user:u_1",
    profile: "scout",
    nodeId: "node-1",
    custodianNodeId: "node-1",
    channels: ["general"],
    cursors: [],
    mirror: [mirror("general", { messages: 12, lastDeltaAt: 1_000 })],
    custody: { held: 0, blocked: 0, settling: 0, settled: 0, lost: 0 },
    outbox: { pending: 0, unknown: 0, failed: 0 },
    lastGoodReadAt: 2_000,
    ...overrides,
  };
}

function mirroredMessage(overrides: Partial<VercelBoardMirroredMessage> & Pick<VercelBoardMirroredMessage, "id" | "channel" | "text">): VercelBoardMirroredMessage {
  return {
    connectionId: "local",
    re: null,
    replyTo: null,
    version: 1,
    by: { actor: "local:user:art+scout", principal: "local:user:art", profile: "scout" },
    labels: {},
    createdAt: 1_000,
    editedAt: null,
    deleted: false,
    noSync: true,
    origin: "board",
    trust: "board_source",
    ...overrides,
  };
}

test("pickMostRecentlyEngagedBoard prefers active held leases, then newest channel delta, then local fallback", () => {
  const fleet = connection({
    id: "general",
    mirror: [mirror("general", { messages: 36, lastDeltaAt: 5_000 })],
  });
  const local = connection({
    id: "local",
    url: "http://127.0.0.1:4100/api/board",
    mirror: [mirror("work", { messages: 4, lastDeltaAt: 9_000 })],
  });
  const active = connection({
    id: "atlas",
    mirror: [mirror("atlas", { messages: 2, lastDeltaAt: 3_000 })],
    custody: { held: 1, blocked: 0, settling: 0, settled: 0, lost: 0 },
    claims: [{ taskId: "7", agentId: "codex-a", profile: "builder", state: "held", epoch: 1, leaseSeconds: 60, until: 100_000, renewedAt: 8_000, renewDueAt: 20_000, startedBy: "operator", flightId: null }],
  });

  expect(pickMostRecentlyEngagedBoard([fleet, local])?.id).toBe("local");
  expect(pickMostRecentlyEngagedBoard([fleet, local, active])?.id).toBe("atlas");
  expect(pickMostRecentlyEngagedBoard([fleet, local, active], "general")?.id).toBe("general");
  expect(() => pickMostRecentlyEngagedBoard([fleet, local], "missing")).toThrow(/No connected board named "missing"/);

  // When activity timestamps tie, loopback local board wins over fleet general.
  const tiedFleet = connection({ id: "general", mirror: [mirror("general", { messages: 1, lastDeltaAt: 1_000 })], lastGoodReadAt: 1_000 });
  const tiedLocal = connection({ id: "local", url: "http://127.0.0.1:4100/api/board", mirror: [mirror("work", { messages: 1, lastDeltaAt: 1_000 })], lastGoodReadAt: 1_000 });
  expect(rankConnectedBoards([tiedFleet, tiedLocal]).map(c => c.id)).toEqual(["local", "general"]);
});

test("localBoardInspectorUrl returns origin for loopback boards and null for remote team boards", () => {
  expect(localBoardInspectorUrl("http://127.0.0.1:4100/api/board")).toBe("http://127.0.0.1:4100");
  expect(localBoardInspectorUrl("http://localhost:4100/api/board")).toBe("http://localhost:4100");
  expect(localBoardInspectorUrl("https://api.vercel.com/v1/messageboard/boards/General?teamId=t")).toBeNull();
});

test("formatBoardSnapshot renders header, Inspector link, tasks, recent messages, and Other boards footer", () => {
  const local = connection({
    id: "local",
    url: "http://127.0.0.1:4100/api/board",
    mirror: [
      mirror("work", { messages: 2, lastDeltaAt: 9_000 }),
      mirror("general", { messages: 1, lastDeltaAt: 8_000 }),
    ],
  });
  const fleet = connection({ id: "general", mirror: [mirror("general", { messages: 36, lastDeltaAt: 5_000 })] });
  const workView: VercelBoardMessagesResponse = {
    connectionId: "local",
    channel: "work",
    conversationId: "chn-work",
    state: "mirrored",
    cursor: null,
    messages: [
      mirroredMessage({
        id: "7",
        channel: "work",
        text: "Verify routing\nMore details",
        labels: { "scout.agent": "dogfood-build-a", "scout.mode": "independent", "scout.assurance": "at-most-once" },
        task: {
          state: "completed",
          owner: "local:user:art",
          needs: [],
          for: "local:user:art+builder",
          epoch: 1,
          claim: null,
          result: "All routing checks passed.",
          reason: null,
        },
      }),
    ],
  };
  const generalView: VercelBoardMessagesResponse = {
    connectionId: "local",
    channel: "general",
    conversationId: "chn-gen",
    state: "mirrored",
    cursor: null,
    messages: [
      mirroredMessage({ id: "6", channel: "general", text: "Local board live." }),
    ],
  };

  const rendered = formatBoardSnapshot({
    selected: local,
    channels: [workView, generalView],
    others: [fleet],
    inspectorUrl: "http://127.0.0.1:4100",
  });
  expect(rendered).toContain("This machine · local [following]");
  expect(rendered).toContain("Inspector: http://127.0.0.1:4100");
  expect(rendered).toContain("#work (1 completed)");
  expect(rendered).toContain("#7 [completed] (dogfood-build-a · independent · at-most-once) Verify routing");
  expect(rendered).toContain("All routing checks passed.");
  expect(rendered).toContain("#general (1 recent)");
  expect(rendered).toContain("#6 [scout] Local board live.");
  expect(rendered).toContain("Other boards: general (fleet, 36 msgs)");
});

test("formatAllBoardsSummary marks the top board and gives setup hint when empty", () => {
  expect(formatAllBoardsSummary([])).toContain("scout board connect --local");
  const local = connection({ id: "local", url: "http://127.0.0.1:4100/api/board", mirror: [mirror("work", { lastDeltaAt: 9_000 })] });
  const fleet = connection({ id: "general", mirror: [mirror("general", { lastDeltaAt: 5_000 })] });
  const summary = formatAllBoardsSummary([fleet, local]);
  expect(summary.split("\n")[0]).toContain("* This machine · local");
  expect(summary.split("\n")[1]).toContain("  Fleet · general");
});
