import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSpineKernel, type SpineKernel } from "@openscout/runtime/spine";
import { queryHeartrate } from "./activity.ts";
import { closeDb } from "./internal/db.ts";
import { queryAgentFlightPhases } from "./internal/sql-helpers.ts";
import { mobileCoordinationActivity } from "./mobile/fleet.ts";

const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;
const originalSupportDir = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  closeDb();
  if (originalControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
  else process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  if (originalSupportDir === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDir;
  for (const kernel of kernels.splice(0)) {
    try { kernel.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pairing Spine reads: queryHeartrate and queryAgentFlightPhases", () => {
  test("reads heartrate counts and active flight phases from spine.sqlite even when aux tables are empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-pairing-spine-"));
    tempDirs.push(dir);
    const controlHome = join(dir, "control-plane");
    mkdirSync(controlHome, { recursive: true });
    process.env.OPENSCOUT_CONTROL_HOME = controlHome;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = dir;
    closeDb();

    // Create an empty legacy control-plane.sqlite alongside spine.sqlite.
    const auxDb = new Database(join(controlHome, "control-plane.sqlite"));
    auxDb.exec("CREATE TABLE activity_items (id TEXT PRIMARY KEY, ts INTEGER); CREATE TABLE invocations (id TEXT PRIMARY KEY, target_agent_id TEXT, state TEXT, flight_metadata_json TEXT);");
    auxDb.close();

    const now = Date.now();
    const kernel = openSpineKernel({ dbPath: join(controlHome, "spine.sqlite"), nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    const mirror = kernel.createShadowMirror();
    mirror.mirrorEntries([
      {
        kind: "message.record",
        message: {
          id: "msg-1",
          conversationId: "conv-1",
          actorId: "operator",
          originNodeId: "node-1",
          class: "agent",
          body: "hello",
          visibility: "workspace",
          policy: "durable",
          createdAt: now - 60_000,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-run",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "agent-active",
          state: "running",
          startedAt: now - 30_000,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-timedout",
          invocationId: "inv-2",
          requesterId: "operator",
          targetAgentId: "agent-timeout",
          state: "running",
          startedAt: now - 20_000,
          metadata: { requesterTimedOut: true },
        },
      },
    ]);

    const heartrate = queryHeartrate(56, Date.now() + 1_000);
    const totalCount = heartrate.buckets.reduce((sum, b) => sum + b.count, 0);
    expect(totalCount).toBe(3); // 1 message + 2 flights in trailing 7d window

    const phases = queryAgentFlightPhases();
    expect(phases.get("agent-active")).toBe("in_turn");
    expect(phases.has("agent-timeout")).toBe(false);

    // Verify mobileCoordinationActivity reads message/conversation metadata from Spine
    // even when aux messages/conversations tables do not exist or are empty.
    const coordinated = mobileCoordinationActivity([
      {
        id: "act-1",
        kind: "message_posted",
        ts: now - 60_000,
        actorId: "operator",
        actorName: "operator",
        actorHarness: null,
        actorModel: null,
        conversationId: "conv-1",
        conversationKind: "channel",
        messageId: "msg-1",
        title: "hello",
        summary: "hello",
        workspaceRoot: null,
      },
    ]);
    expect(coordinated).toHaveLength(1);
    expect(coordinated[0]!.messageId).toBe("msg-1");
  });
});
