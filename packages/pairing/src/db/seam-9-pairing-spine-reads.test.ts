import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSpineKernel, type SpineKernel } from "@openscout/runtime/spine";
import { SQLiteControlPlaneStore } from "../../../runtime/src/sqlite-store.ts";
import { queryActivity } from "./activity.ts";
import {
  queryAgentById,
  queryAgentIdsByEndpointSessionId,
  queryAgents,
} from "./agents.ts";
import {
  liveFleetRuns,
  queryFleetActivity,
  queryFleetAskRows,
} from "./fleet.ts";
import { closeDb } from "./internal/db.ts";
import { querySessionTaskLinksForAgents } from "./internal/session-task-links.ts";
import { queryMobileAgentDetail, queryMobileAgents } from "./mobile/agents.ts";
import { queryMobileWorkspaces } from "./mobile/workspaces.ts";
import {
  queryFlightRecordById,
  queryFlightRecords,
  queryFollowTarget,
  queryInvocationById,
  queryInvocations,
} from "./runs.ts";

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

describe("Seam 9: pairing DB reads from Spine with empty aux core tables", () => {
  test("reads agents, endpoints, invocations, flights, follow targets, fleet runs, workspaces, and activity from spine.sqlite even when aux actors/agents/agent_endpoints/invocations/non-collab activity_items are empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam9-pairing-"));
    tempDirs.push(dir);
    const controlHome = join(dir, "control-plane");
    mkdirSync(controlHome, { recursive: true });
    process.env.OPENSCOUT_CONTROL_HOME = controlHome;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = dir;
    closeDb();

    const now = Date.now();
    // Create an aux DB that has ONLY active aux tables (collaboration_records + one collaboration_event activity_item),
    // with ZERO rows in actors, agents, agent_endpoints, invocations, messages, flights, conversations.
    const aux = new SQLiteControlPlaneStore(join(controlHome, "control-plane.sqlite"), { auxOnly: true });
    aux.recordCollaborationRecord({
      id: "work-s9-1",
      kind: "work_item",
      state: "working",
      acceptanceState: "none",
      title: "Seam 9 work title",
      createdById: "operator",
      ownerId: "agent-s9",
      conversationId: "dm.operator.agent-s9",
      createdAt: now - 30_000,
      updatedAt: now - 10_000,
    });
    aux.writerDb.query(
      `INSERT INTO activity_items (
         id, kind, ts, actor_id, title, summary, conversation_id, workspace_root, agent_id, record_id
       ) VALUES (?1, 'collaboration_event', ?2, 'agent-s9', 'Collab update', 'Updated work item', 'dm.operator.agent-s9', '/tmp/proj-s9', 'agent-s9', 'work-s9-1')`,
    ).run("act-collab-1", now - 5_000);
    aux.close();

    // Populate Spine with node, operator actor, agent, endpoint, conversation, message, invocation, flight.
    const kernel = openSpineKernel({ dbPath: join(controlHome, "spine.sqlite"), nodeId: "node-s9", heartbeatMs: 0 });
    kernels.push(kernel);
    kernel.createShadowMirror().mirrorEntries([
      {
        kind: "node.upsert",
        node: {
          id: "node-s9",
          meshId: "mesh-1",
          name: "Seam 9 Node",
          hostName: "seam9-host",
          brokerUrl: "http://127.0.0.1:43110",
          advertiseScope: "local",
          capabilities: ["broker"],
          registeredAt: now - 60_000,
          lastSeenAt: now - 1_000,
        },
      },
      {
        kind: "actor.upsert",
        actor: {
          id: "operator",
          kind: "person",
          displayName: "Art",
          handle: "operator",
          labels: [],
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-s9",
          kind: "agent",
          displayName: "Seam 9 Agent",
          handle: "agent-s9",
          labels: ["builder"],
          definitionId: "def-s9",
          agentClass: "general",
          homeNodeId: "node-s9",
          authorityNodeId: "node-s9",
          advertiseScope: "local",
          capabilities: ["invoke", "chat"],
          wakePolicy: "on_demand",
          defaultSelector: "@agent-s9",
          metadata: {
            project: "proj-s9",
            branch: "main",
          },
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-s9-1",
          agentId: "agent-s9",
          nodeId: "node-s9",
          harness: "codex",
          transport: "codex_app_server",
          state: "active",
          sessionId: "sess-s9-123",
          projectRoot: "/tmp/proj-s9",
          cwd: "/tmp/proj-s9",
          updatedAt: now - 2_000,
          metadata: {
            model: "gpt-5.4",
            observedModel: "gpt-5.4",
            threadId: "thread-s9-123",
            branch: "main",
          },
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "dm.operator.agent-s9",
          kind: "direct",
          title: "DM Seam 9",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node-s9",
          participantIds: ["operator", "agent-s9"],
          createdAt: now - 50_000,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg-s9-1",
          conversationId: "dm.operator.agent-s9",
          actorId: "operator",
          originNodeId: "node-s9",
          class: "agent",
          body: "Please run seam 9 check",
          visibility: "workspace",
          policy: "durable",
          createdAt: now - 20_000,
          metadata: {
            invocationId: "inv-s9-1",
            flightId: "flt-s9-1",
            collaborationRecordId: "work-s9-1",
          },
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg-s9-2",
          conversationId: "dm.operator.agent-s9",
          actorId: "agent-s9",
          originNodeId: "node-s9",
          class: "agent",
          body: "Seam 9 check in progress",
          replyToMessageId: "msg-s9-1",
          visibility: "workspace",
          policy: "durable",
          createdAt: now - 15_000,
        },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv-s9-1",
          requesterId: "operator",
          requesterNodeId: "node-s9",
          targetAgentId: "agent-s9",
          action: "consult",
          task: "Run seam 9 check",
          conversationId: "dm.operator.agent-s9",
          messageId: "msg-s9-1",
          collaborationRecordId: "work-s9-1",
          ensureAwake: true,
          stream: true,
          createdAt: now - 19_000,
          execution: {
            mode: "inline",
            targetSessionId: "sess-s9-123",
          },
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-s9-1",
          invocationId: "inv-s9-1",
          requesterId: "operator",
          targetAgentId: "agent-s9",
          state: "running",
          summary: "Working on seam 9",
          startedAt: now - 18_000,
          metadata: {
            sessionTrace: [
              {
                endpointId: "ep-s9-1",
                sessionId: "sess-s9-123",
                startedAt: now - 18_000,
                lastAcknowledgedAt: now - 18_000,
              },
            ],
          },
        },
      },
    ]);

    // 1. Agent & endpoint queries
    const agents = queryAgents();
    expect(agents.map((a) => a.id)).toContain("agent-s9");
    const agent = queryAgentById("agent-s9");
    expect(agent?.name).toBe("Seam 9 Agent");
    expect(agent?.harness).toBe("codex");
    expect(agent?.projectRoot).toBe("/tmp/proj-s9");
    expect(queryAgentIdsByEndpointSessionId(["sess-s9-123"]).get("sess-s9-123")).toBe("agent-s9");

    // 2. Mobile agents & workspaces
    const mobileAgents = queryMobileAgents();
    expect(mobileAgents.some((a) => a.id === "agent-s9" && a.title === "Seam 9 Agent")).toBe(true);
    const mobileDetail = queryMobileAgentDetail("agent-s9");
    expect(mobileDetail?.id).toBe("agent-s9");
    expect(mobileDetail?.recentActivity.length).toBeGreaterThanOrEqual(2);
    const workspaces = queryMobileWorkspaces();
    expect(workspaces.some((w) => w.root === "/tmp/proj-s9")).toBe(true);

    // 3. Runs, flights, invocations, follow target, session task links
    expect(queryFlightRecordById("flt-s9-1")?.state).toBe("running");
    expect(queryInvocationById("inv-s9-1")?.task).toBe("Run seam 9 check");
    expect(queryInvocations({ conversationId: "dm.operator.agent-s9" })).toHaveLength(1);
    expect(queryFlightRecords({ conversationId: "dm.operator.agent-s9" })).toHaveLength(1);
    const follow = queryFollowTarget({ workId: "work-s9-1" });
    expect(follow.invocationId).toBe("inv-s9-1");
    expect(follow.flightId).toBe("flt-s9-1");
    expect(follow.sessionId).toBe("sess-s9-123");
    expect(follow.harnessSessionId).toBe("thread-s9-123");
    const taskLinks = querySessionTaskLinksForAgents(["agent-s9"]);
    expect(taskLinks.get("agent-s9")?.workItemId).toBe("work-s9-1");
    expect(taskLinks.get("agent-s9")?.workItemTitle).toBe("Seam 9 work title");
    expect(taskLinks.get("agent-s9")?.currentTask).toBe("Run seam 9 check");

    // 4. Fleet & activity
    const fleetRuns = liveFleetRuns();
    expect(fleetRuns.find((r) => r.invocationId === "inv-s9-1")).toMatchObject({
      agentId: "agent-s9", flightId: "flt-s9-1", conversationId: "dm.operator.agent-s9", sessionId: "thread-s9-123",
    });
    const fleetAsks = queryFleetAskRows(["operator"], 10);
    expect(fleetAsks.some((r) => r.invocation_id === "inv-s9-1" && r.target_agent_id === "agent-s9")).toBe(true);
    const fleetActivity = queryFleetActivity({ limit: 10 });
    expect(fleetActivity.some((a) => a.messageId === "msg-s9-1" && a.title?.includes("Please run seam 9 check"))).toBe(true);
    expect(fleetActivity.some((a) => a.id === "act-collab-1")).toBe(true);
    const webActivity = queryActivity(10);
    expect(webActivity.some((a) => a.messageId === "msg-s9-1" && a.title?.includes("Please run seam 9 check"))).toBe(true);
    expect(webActivity.some((a) => a.id === "act-collab-1" && a.actorName === "Seam 9 Agent")).toBe(true);
  });
});
