import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationDefinition, FlightRecord } from "@openscout/protocol";
import { isOpaqueChannelId } from "@openscout/protocol";
import { BrokerChannelInviteService } from "./broker-channel-invite-service.js";
import { RoomConveneService } from "./room-convene-service.js";

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), "scout-room-convene-"));
  const stateFilePath = join(dir, "room-convenes.json");
  const conversations = new Map<string, ConversationDefinition>();
  const flights = new Map<string, FlightRecord>();
  const activeFlightByInvocation = new Map<string, FlightRecord>();
  const roomMessages: Array<{ conversationId: string; body: string }> = [];
  const escalations: Array<{ target: string; summary: string; missingCount: number }> = [];
  const summons: Array<{ label: string; prompt: string }> = [];
  let clock = 1_700_000_000_000;

  const updateConversation = async (
    conversationId: string,
    mutate: (current: ConversationDefinition | undefined) => ConversationDefinition | null | undefined,
  ) => {
    const next = mutate(conversations.get(conversationId));
    if (next === null || next === undefined) {
      return { conversation: conversations.get(conversationId) ?? null };
    }
    conversations.set(conversationId, next);
    return { conversation: next };
  };

  const channelInvites = new BrokerChannelInviteService({
    runtime: {
      snapshot: () => ({
        nodes: {},
        actors: { "guest-peer-claude": { id: "guest-peer-claude", kind: "agent", displayName: "peer-b/claude" } },
        agents: {},
        endpoints: {},
        conversations: Object.fromEntries(conversations.entries()),
        messages: {},
        flights: {},
        invocations: {},
        deliveries: {},
        collaborationRecords: {},
        collaborationEvents: {},
      }) as any,
    },
    updateConversation,
  });

  const makeService = (overrides: {
    summonFailFor?: string;
    publicOrigin?: string;
  } = {}) =>
    new RoomConveneService({
      nodeId: "node-local",
      operatorId: "operator",
      stateFilePath,
      now: () => clock,
      resolveRouteOrigin: (explicit) => {
        if (explicit) return { origin: explicit, source: "explicit" };
        if (overrides.publicOrigin) return { origin: overrides.publicOrigin, source: "public_origin" };
        return { origin: "http://100.64.0.10:43120", source: "mesh_origin" };
      },
      updateConversation,
      getConversation: (id) => conversations.get(id),
      channelInvites,
      getFlight: (id) => flights.get(id),
      flightForInvocation: (invocationId) => activeFlightByInvocation.get(invocationId),
      postRoomMessage: async ({ conversationId, actorId, body, replyToMessageId }) => {
        const messageId = `msg-${roomMessages.length + 1}`;
        roomMessages.push({ conversationId, body });
        return { messageId, createdAt: clock };
      },
      readRoomMessages: async ({ conversationId, limit }) =>
        roomMessages
          .filter((m) => m.conversationId === conversationId)
          .slice(-limit)
          .map((m, idx) => ({
            id: `msg-${idx + 1}`,
            actorId: "operator",
            body: m.body,
            createdAt: clock + idx,
          })),
      escalateMissing: async ({ target, summary, missing }) => {
        escalations.push({ target, summary, missingCount: missing.length });
        return { invocationId: `inv-esc-${escalations.length}` };
      },
      inspectBoardConnection: async () => ({
        connectionId: "vercel-board-1",
        team: "acme",
        board: "sync",
        channels: ["scout/work"],
      }),
      summonParticipant: async ({ participant, prompt }) => {
        summons.push({ label: participant.label, prompt });
        if (overrides.summonFailFor && participant.label === overrides.summonFailFor) {
          throw new Error("peer offline");
        }
        const flightId = `flt-${participant.id}`;
        flights.set(flightId, {
          id: flightId,
          invocationId: `inv-${participant.id}`,
          requesterId: "operator",
          targetAgentId: participant.actorId ?? participant.label,
          state: "running",
          startedAt: clock,
        } as FlightRecord);
        return {
          invocationId: `inv-${participant.id}`,
          flightId,
          actorId: participant.actorId ?? `actor-${participant.label}`,
        };
      },
    });

  return {
    dir,
    stateFilePath,
    conversations,
    flights,
    activeFlightByInvocation,
    channelInvites,
    roomMessages,
    escalations,
    summons,
    advance: (ms: number) => { clock += ms; },
    makeService,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("RoomConveneService", () => {
  test("convenes a local room, uses publicOrigin when configured, never persists raw token, and reaches ready", async () => {
    const h = createHarness();
    try {
      const service = h.makeService({ publicOrigin: "https://router.example.test" });
      const created = await service.convene({
        title: "release-sync",
        venue: "local",
        topic: "Coordinate release branches",
        participants: [
          "operator",
          "agent:builder",
          "host:peer-b:/repo/scout:claude",
        ],
        message: "Join and share your branch status.",
        joinTimeoutSeconds: 60,
        onMissing: "scoutbot",
      });

      expect(created.convene.venue).toBe("local");
      expect(isOpaqueChannelId(created.convene.channelId)).toBe(true);
      expect(created.convene.routeOrigin).toBe("https://router.example.test");
      expect(created.convene.routeSource).toBe("public_origin");
      expect(created.linkGuidance).toContain("convene.operatorUrl by default");
      expect(created.convene.operatorUrl).toBe(`https://router.example.test/chats?channel=${created.convene.channelId}`);
      expect(created.convene.roomUrl).toBe(`https://router.example.test/chat?channel=${created.convene.channelId}`);
      expect(created.joinUrl).toContain("https://router.example.test/invite/");
      expect(created.convene.state).toBe("convening");
      expect(created.convene.summary).toEqual({ total: 3, joined: 1, pending: 2, failed: 0, timedOut: 0 });
      expect(h.summons).toHaveLength(2);
      for (const { prompt } of h.summons) {
        expect(prompt).toContain('scout chat join "https://router.example.test/invite/');
        expect(prompt).not.toContain("/chats?");
      }

      // Raw token must never appear in persisted state.
      const persisted = readFileSync(h.stateFilePath, "utf8");
      const rawToken = created.joinUrl!.split("/invite/")[1]!;
      expect(persisted).not.toContain(rawToken);

      // Builder joins the room roster; remote host flight completes.
      const conv = h.conversations.get(created.convene.channelId)!;
      h.conversations.set(conv.id, { ...conv, participantIds: [...conv.participantIds, "builder"] });
      const hostSeat = created.convene.participants.find((p) => p.kind === "host")!;
      h.flights.set(hostSeat.flightId!, {
        ...h.flights.get(hostSeat.flightId!)!,
        state: "completed",
        completedAt: Date.now(),
      });

      const status = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(status.convene?.state).toBe("ready");
      expect(status.convene?.summary).toEqual({ total: 3, joined: 3, pending: 0, failed: 0, timedOut: 0 });
      expect(h.escalations).toHaveLength(0);
      expect(h.roomMessages.some((m) => m.body.includes("All 3 participants have joined"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("attaching and reloading a legacy room preserve the exact channel in the operator link", async () => {
    const h = createHarness();
    try {
      const service = h.makeService();
      const { convene } = await service.convene({
        title: "project sync",
        venue: "local",
        channelId: "channel.project & QA",
        routeOrigin: "https://host.example.test/",
        participants: ["operator"],
        joinTimeoutSeconds: 30,
        onMissing: "error",
      });
      const operatorUrl = "https://host.example.test/chats?channel=channel.project%20%26%20QA";
      expect(convene.operatorUrl).toBe(operatorUrl);
      expect(convene.roomUrl).toBe("https://host.example.test/chat?channel=channel.project%20%26%20QA");

      const saved = JSON.parse(readFileSync(h.stateFilePath, "utf8"));
      delete saved.convenes[0].operatorUrl;
      writeFileSync(h.stateFilePath, JSON.stringify(saved));
      const reloaded = h.makeService();
      const status = await reloaded.status({ id: convene.id, reconcile: false, limit: 20 });
      expect(status.convene?.operatorUrl).toBe(operatorUrl);
      expect(status.convene?.roomUrl).toBe(convene.roomUrl);
      expect(status.convene).not.toHaveProperty("joinUrl");
      expect(status.linkGuidance).toContain("convene.operatorUrl");
      const list = await reloaded.status({ reconcile: false, limit: 20 });
      expect(list.linkGuidance).toBe(status.linkGuidance);
      expect(list.convenes?.[0]?.operatorUrl).toBe(operatorUrl);
    } finally {
      h.cleanup();
    }
  });

  test("tracks failed and timed-out participants and escalates once to scoutbot", async () => {
    const h = createHarness();
    try {
      const service = h.makeService({ summonFailFor: "offline-agent" });
      const created = await service.convene({
        title: "triage-room",
        venue: "local",
        participants: ["operator", "agent:offline-agent", "agent:slow-agent"],
        joinTimeoutSeconds: 30,
        onMissing: "scoutbot",
      });

      expect(created.convene.summary).toEqual({ total: 3, joined: 1, pending: 1, failed: 1, timedOut: 0 });
      expect(h.escalations).toHaveLength(0); // slow-agent is still within timeout.

      // Advance past join deadline: slow-agent times out and Scoutbot is escalated once.
      h.advance(35_000);
      const afterTimeout = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(afterTimeout.convene?.state).toBe("degraded");
      expect(afterTimeout.convene?.summary).toEqual({ total: 3, joined: 1, pending: 0, failed: 1, timedOut: 1 });
      expect(afterTimeout.convene?.escalationTarget).toBe("scoutbot");
      expect(afterTimeout.convene?.escalationInvocationId).toBe("inv-esc-1");
      expect(h.escalations).toHaveLength(1);
      expect(h.escalations[0]?.missingCount).toBe(2);
      expect(h.escalations[0]?.summary).toContain(`/chats?channel=${created.convene.channelId}`);
      expect(h.escalations[0]?.summary).not.toContain("/invite/");
      expect(h.roomMessages.some((message) => message.body.includes("/chats?"))).toBe(false);

      // Re-reading status (even from a freshly reloaded instance) does not double-escalate.
      const reloaded = h.makeService();
      const second = await reloaded.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(second.convene?.state).toBe("degraded");
      expect(h.escalations).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("reports missing participants once in an onMissing error room, across sweeps and restarts", async () => {
    const h = createHarness();
    try {
      const created = await h.makeService({ summonFailFor: "offline-agent" }).convene({
        title: "review-room",
        venue: "local",
        participants: ["operator", "agent:offline-agent"],
        joinTimeoutSeconds: 30,
        onMissing: "error",
      });
      const reports = () => h.roomMessages.filter((message) => message.body.includes("offline-agent"));
      expect(reports()).toHaveLength(1);

      const service = h.makeService();
      await service.reconcileAll();
      h.advance(60_000);
      await service.reconcileAll();
      await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(reports()).toHaveLength(1);

      // A room stored by an older runtime never recorded that it was reported.
      const stored = JSON.parse(readFileSync(h.stateFilePath, "utf8"));
      delete stored.convenes[0].missingReportedAt;
      writeFileSync(h.stateFilePath, JSON.stringify(stored));
      const upgraded = h.makeService();
      await upgraded.reconcileAll();
      expect(reports()).toHaveLength(1);

      // The seat can still join late; the sweep notices and the room is ready.
      const conversation = h.conversations.get(created.convene.channelId)!;
      h.conversations.set(conversation.id, { ...conversation, participantIds: [...conversation.participantIds, "offline-agent"] });
      await upgraded.reconcileAll();
      const joined = await upgraded.status({ id: created.convene.id, limit: 20 });
      expect(joined.convene?.state).toBe("ready");
      expect(h.roomMessages.at(-1)?.body).toContain("have joined");
    } finally {
      h.cleanup();
    }
  });

  test("stops sweeping a reported room, but an explicit read still finds a late join", async () => {
    const h = createHarness();
    try {
      const service = h.makeService({ summonFailFor: "offline-agent" });
      const { convene } = await service.convene({
        title: "quiet-room",
        venue: "local",
        participants: ["operator", "agent:offline-agent"],
        joinTimeoutSeconds: 30,
        onMissing: "error",
      });
      h.advance(60 * 60 * 1000);
      const conversation = h.conversations.get(convene.channelId)!;
      h.conversations.set(conversation.id, { ...conversation, participantIds: [...conversation.participantIds, "offline-agent"] });
      await service.reconcileAll();
      expect((await service.status({ id: convene.id, limit: 20 })).convene?.state).toBe("degraded");
      expect((await service.status({ reconcile: true, limit: 20 })).convenes?.[0]?.state).toBe("ready");
    } finally {
      h.cleanup();
    }
  });

  test("convenes on vercel-board using existing connection coordinates", async () => {
    const h = createHarness();
    try {
      const service = h.makeService();
      const created = await service.convene({
        title: "board-review",
        venue: "vercel-board",
        participants: [
          { kind: "agent", agentId: "builder", role: "builder" },
          { kind: "agent", agentId: "reviewer", role: "reviewer" },
        ],
        joinTimeoutSeconds: 90,
        onMissing: "error",
      });

      expect(created.convene.venue).toBe("vercel-board");
      expect(created.convene.routeSource).toBe("vercel_board");
      expect(created.linkGuidance).toBeUndefined();
      expect(created.convene.operatorUrl).toBeNull();
      expect(created.convene.roomUrl).toBeNull();
      expect(created.joinUrl).toBeNull();
      expect(created.convene.board).toEqual({
        connectionId: "vercel-board-1",
        team: "acme",
        board: "sync",
        channel: "scout/work",
      });
      expect(h.summons).toHaveLength(2);
      expect(h.summons[0]?.prompt).toContain("Vercel Board target: acme/sync (channel: scout/work)");
    } finally {
      h.cleanup();
    }
  });

  test("follows remote peer handoff via flightForInvocation and marks seat joined on invite redemption", async () => {
    const h = createHarness();
    try {
      const service = h.makeService();
      const created = await service.convene({
        title: "mesh-handoff",
        venue: "local",
        participants: ["operator", "host:peer-b:/repo/app:claude"],
        joinTimeoutSeconds: 90,
        onMissing: "scoutbot",
      });

      const hostSeat = created.convene.participants.find((p) => p.kind === "host")!;
      // Simulate local placeholder flight getting cancelled after handoff to remote peer flight.
      h.flights.set(hostSeat.flightId!, {
        ...h.flights.get(hostSeat.flightId!)!,
        state: "cancelled",
      });
      h.activeFlightByInvocation.set(hostSeat.invocationId!, {
        id: "flt-remote-live",
        invocationId: hostSeat.invocationId!,
        requesterId: "operator",
        targetAgentId: "session-remote",
        state: "running",
        startedAt: Date.now(),
      } as FlightRecord);

      const mid = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(mid.convene?.state).toBe("convening");
      expect(mid.convene?.participants.find((p) => p.kind === "host")?.flightId).toBe("flt-remote-live");
      expect(h.escalations).toHaveLength(0);

      // Simulate the remote participant redeeming its per-seat invite.
      const summonPrompt = h.summons[0]!.prompt;
      const tokenMatch = summonPrompt.match(/\/invite\/([A-Za-z0-9_-]+)/);
      expect(tokenMatch?.[1]).toBeTruthy();
      const { createHash } = await import("node:crypto");
      const tokenHash = createHash("sha256").update(tokenMatch![1]!, "utf8").digest("hex");
      const redeemed = await h.channelInvites.redeem({
        kind: "channel.invite.redeem",
        channelId: created.convene.channelId,
        tokenHash,
        redemptionId: "red-1",
        redeemedAt: 1_700_000_005_000,
        request: {
          actorId: "guest-peer-claude",
          displayName: "peer-b/claude",
        },
      });
      expect(redeemed.ok).toBe(true);

      const done = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(done.convene?.state).toBe("ready");
      expect(done.convene?.participants.find((p) => p.kind === "host")).toMatchObject({
        status: "joined",
        actorId: "guest-peer-claude",
      });

      // Verify rooms.say + rooms.read work by title and convene ID.
      const posted = await service.say({
        room: "mesh-handoff",
        body: "Hello from MCP!",
        actorId: "operator",
      });
      expect(posted.channelId).toBe(created.convene.channelId);
      const read = await service.read({ room: created.convene.id, limit: 10 });
      expect(read.messages.some((m) => m.body === "Hello from MCP!")).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("ignores cancelled host placeholder flight before joinDeadlineAt until redemption or timeout", async () => {
    const h = createHarness();
    try {
      const service = h.makeService();
      const created = await service.convene({
        title: "placeholder-guard",
        venue: "local",
        participants: ["operator", "host:peer-b:/repo/app:claude"],
        joinTimeoutSeconds: 90,
        onMissing: "scoutbot",
      });
      const hostSeat = created.convene.participants.find((p) => p.kind === "host")!;
      h.flights.set(hostSeat.flightId!, {
        ...h.flights.get(hostSeat.flightId!)!,
        state: "cancelled",
      });

      // Before deadline: stays convening with zero premature escalation.
      const beforeDeadline = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(beforeDeadline.convene?.state).toBe("convening");
      expect(h.escalations).toHaveLength(0);

      // After deadline: escalates once to scoutbot.
      h.advance(95_000);
      const afterDeadline = await service.status({ id: created.convene.id, reconcile: true, limit: 20 });
      expect(afterDeadline.convene?.state).toBe("degraded");
      expect(h.escalations).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });
});
