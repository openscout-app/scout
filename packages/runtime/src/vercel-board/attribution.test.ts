import { describe, expect, test } from "bun:test";
import { vercelBoardAgentProfile, type VercelBoardHandoff, type VercelBoardMirroredMessage } from "@openscout/protocol";
import { buildActorIdentityCatalog } from "../actor-identity-catalog.js";
import { resolveVercelBoardActors } from "./attribution.js";

describe("vercel-board actor attribution adapter", () => {
  const catalog = buildActorIdentityCatalog({
    localNodeId: "host-a-openscout",
    operatorId: "operator",
    operatorLabel: "You",
    nodes: {
      "host-a-openscout": { id: "host-a-openscout", name: "host-a", meshId: "m", advertiseScope: "local", registeredAt: 1 },
      "host-b-openscout": { id: "host-b-openscout", name: "host-b", meshId: "m", advertiseScope: "local", registeredAt: 1 },
    },
    agents: {
      "web-app-purcell.host-a": {
        id: "web-app-purcell.host-a",
        kind: "agent",
        displayName: "web-app-purcell",
        handle: "web-app-purcell",
        definitionId: "web-app-purcell",
        agentClass: "builder",
        capabilities: ["chat", "execute"],
        wakePolicy: "on_demand",
        homeNodeId: "host-a-openscout",
        authorityNodeId: "host-a-openscout",
        advertiseScope: "local",
        ownerId: "operator",
        roster: { number: 371, numberText: "371", projectCode: "WA", code: "WA-371", label: "WA 371" },
      },
      "codex-remote.host-b": {
        id: "codex-remote.host-b",
        kind: "agent",
        displayName: "codex-remote",
        handle: "codex-remote",
        definitionId: "codex-remote",
        agentClass: "builder",
        capabilities: ["chat", "execute"],
        wakePolicy: "on_demand",
        homeNodeId: "host-b-openscout",
        authorityNodeId: "host-b-openscout",
        advertiseScope: "local",
        ownerId: "operator",
        roster: { number: 12, numberText: "012", projectCode: "OS", code: "OS-012", label: "OS 012" },
      },
    },
    endpoints: {
      "ep-1": {
        id: "ep-1",
        agentId: "web-app-purcell.host-a",
        nodeId: "host-a-openscout",
        harness: "codex",
        transport: "codex_app_server",
        state: "active",
        sessionId: "session-mx3oj9xe",
        projectRoot: "/tmp/web-app",
      },
      "ep-2": {
        id: "ep-2",
        agentId: "codex-remote.host-b",
        nodeId: "host-b-openscout",
        harness: "codex",
        transport: "codex_app_server",
        state: "idle",
        sessionId: "session-a4adec70",
        projectRoot: "/tmp/openscout",
      },
    },
  });

  test("resolves hashed Vercel Board profiles, custodian claims, and operator posts cleanly", () => {
    const purcellProfile = vercelBoardAgentProfile("web-app-purcell.host-a");
    const messages: VercelBoardMirroredMessage[] = [
      {
        connectionId: "general",
        id: "msg_1",
        channel: "general",
        re: null,
        replyTo: null,
        version: 1,
        text: "Task posted by operator",
        labels: { "scout.agent": "operator" },
        by: { actor: "vercel:user:u1+scout", principal: "vercel:user:u1", profile: "scout", scoutActorId: "operator" },
        origin: "scout",
        noSync: true,
        deleted: false,
        createdAt: 1000,
        editedAt: null,
        trust: "board_source",
      },
      {
        connectionId: "general",
        id: "msg_2",
        channel: "general",
        re: "msg_1",
        replyTo: "msg_1",
        version: 1,
        text: "ACK from remote agent",
        labels: {},
        by: { actor: "vercel:user:u1+session-a4adec70", principal: "vercel:user:u1", profile: "session-a4adec70" },
        origin: "scout",
        noSync: true,
        deleted: false,
        createdAt: 2000,
        editedAt: null,
        trust: "board_source",
      },
      {
        connectionId: "general",
        id: "msg_3",
        channel: "general",
        re: "msg_1",
        replyTo: "msg_1",
        version: 1,
        text: "Done from local agent",
        labels: { "scout.agent": "web-app-purcell.host-a" },
        by: { actor: `vercel:user:u1+${purcellProfile}`, principal: "vercel:user:u1", profile: purcellProfile },
        origin: "scout",
        noSync: true,
        deleted: false,
        createdAt: 3000,
        editedAt: null,
        trust: "board_source",
      },
    ];

    const handoffs: VercelBoardHandoff[] = [
      {
        id: "h-1",
        source: "vercel_board",
        connectionId: "general",
        channel: "general",
        taskId: "msg_1",
        kind: "claimed",
        at: 1500,
        cursor: "1",
        actor: { actor: "vercel:user:u1+scout", principal: "vercel:user:u1", profile: "scout" },
        to: "vercel:user:u1+session-mx3oj9xe-g3a00o",
        scout: {
          agentId: "session-mx3oj9xe",
          flightId: "flt-1",
          attemptId: "att-1",
        },
      },
    ];

    const resolved = resolveVercelBoardActors(
      { messages, handoffs },
      { operatorPrincipal: "vercel:user:u1", custodianProfile: "scout", operatorId: "operator" },
      catalog,
    );

    expect(resolved["vercel:user:u1+scout"]?.kind).toBe("operator");
    expect(resolved["vercel:user:u1+scout"]?.label).toBe("You");

    expect(resolved["vercel:user:u1+session-a4adec70"]?.kind).toBe("agent");
    expect(resolved["vercel:user:u1+session-a4adec70"]?.label).toBe("codex-remote");
    expect(resolved["vercel:user:u1+session-a4adec70"]?.roster?.code).toBe("OS-012");
    expect(resolved["vercel:user:u1+session-a4adec70"]?.host).toBe("host-b");
    expect(resolved["vercel:user:u1+session-a4adec70"]?.isRemote).toBe(true);

    expect(resolved[`vercel:user:u1+${purcellProfile}`]?.label).toBe("web-app-purcell");
    expect(resolved[`vercel:user:u1+${purcellProfile}`]?.roster?.code).toBe("WA-371");
    expect(resolved[`vercel:user:u1+${purcellProfile}`]?.harness).toBe("codex");

    expect(resolved["vercel:user:u1+session-mx3oj9xe-g3a00o"]?.label).toBe("web-app-purcell");
    expect(resolved["session-mx3oj9xe"]?.label).toBe("web-app-purcell");

    const handoffOnly = resolveVercelBoardActors(
      { handoffs },
      { operatorPrincipal: "vercel:user:u1", custodianProfile: "scout", operatorId: "operator" },
      catalog,
    );
    expect(handoffOnly["vercel:user:u1+scout"]?.kind).toBe("system");
    expect(handoffOnly["vercel:user:u1+scout"]?.label).toBe("Scout");
  });
});
