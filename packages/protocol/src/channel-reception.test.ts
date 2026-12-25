import { describe, expect, test } from "bun:test";

import {
  CHANNEL_RECEPTION_STALE_AFTER_MS,
  channelReceptionRouteKind,
  deriveChannelReception,
  type ChannelReceptionEvidence,
  type ChannelReceptionState,
} from "./channel-reception.js";

const NOW = 1_700_000_000_000;

const evidence = (overrides: Partial<ChannelReceptionEvidence> = {}): ChannelReceptionEvidence => ({
  nowMs: NOW,
  attachedSessionId: "sess.tesla",
  endpoint: {
    state: "idle",
    transport: "claude_stream_json",
    sessionId: "sess.tesla",
    lastSeenAt: NOW - 1_000,
  },
  ...overrides,
});

describe("channel reception", () => {
  test("classifies persistent, wake-on-delivery, and absent transport route kinds", () => {
    const cases: Array<[Parameters<typeof channelReceptionRouteKind>[0], ReturnType<typeof channelReceptionRouteKind>]> = [
      ["claude_stream_json", "persistent"],
      ["codex_app_server", "persistent"],
      ["claude_channel", "persistent"],
      ["claude_resume", "wake_on_delivery"],
      ["codex_exec", "wake_on_delivery"],
      ["tmux", "wake_on_delivery"],
      [null, "none"],
    ];
    for (const [transport, expected] of cases) {
      expect(channelReceptionRouteKind(transport)).toBe(expected);
    }
  });

  test("distinguishes persistent listening routes from wake-on-delivery resume and tmux routes", () => {
    const live = deriveChannelReception(evidence());
    expect(live).toMatchObject({ state: "ready_to_receive", listening: true, routeKind: "persistent" });

    const resume = deriveChannelReception(
      evidence({ endpoint: { state: "idle", transport: "claude_resume", sessionId: "sess.tesla", lastSeenAt: NOW } }),
    );
    expect(resume).toMatchObject({ state: "ready_to_receive", listening: false, summary: "Wakes on delivery" });
    expect(resume.detail).toContain("nothing is watching the channel between messages");
    expect(resume.detail).toContain("resuming session sess.tesla");
    expect(resume.detail).toContain("never replaced");
    expect(resume.detail).not.toContain("new run");

    const tmux = deriveChannelReception(
      evidence({ endpoint: { state: "idle", transport: "tmux", sessionId: "sess.tesla", lastSeenAt: NOW } }),
    );
    expect(tmux.listening).toBe(false);
    expect(tmux.detail).toContain("steering session sess.tesla");
  });

  test("maps endpoint lifecycle states to connecting, disconnected, or unavailable with explanations", () => {
    const stateMatrix: Array<[NonNullable<ChannelReceptionEvidence["endpoint"]>["state"], ChannelReceptionState, string?]> = [
      ["attaching", "connecting"],
      ["waking", "connecting"],
      ["offline", "disconnected"],
      ["stopped", "disconnected"],
      ["superseded", "disconnected", "membership stands"],
      ["unreachable", "unavailable"],
      ["failed", "unavailable"],
    ];

    for (const [endpointState, expectedState, detailSnippet] of stateMatrix) {
      const reception = deriveChannelReception(
        evidence({ endpoint: { state: endpointState, transport: "claude_stream_json", sessionId: "sess.tesla", lastSeenAt: NOW } }),
      );
      expect(reception.state).toBe(expectedState);
      expect(reception.listening).toBe(false);
      expect(reception.detail.length).toBeGreaterThan(20);
      expect(reception.summary.length).toBeGreaterThan(0);
      if (detailSnippet) expect(reception.detail).toContain(detailSnippet);
    }

    const idle = deriveChannelReception(evidence());
    expect(idle.detail.length).toBeGreaterThan(20);
    expect(idle.summary.length).toBeGreaterThan(0);
  });

  test("enforces freshness and liveness proofs for persistent routes while keeping wake-on-delivery reachable", () => {
    const staleAt = NOW - CHANNEL_RECEPTION_STALE_AFTER_MS - 1;
    expect(
      deriveChannelReception(evidence({ endpoint: { state: "idle", transport: "claude_stream_json", sessionId: "sess.tesla", lastSeenAt: staleAt } })),
    ).toMatchObject({ state: "disconnected", listening: false, evidenceAt: staleAt });

    const unobservedPersistent = deriveChannelReception(
      evidence({ endpoint: { state: "working", transport: "codex_app_server", sessionId: "sess.tesla", lastSeenAt: null } }),
    );
    expect(unobservedPersistent).toMatchObject({ state: "connecting", listening: false, evidenceAt: null });
    expect(unobservedPersistent.detail).toContain("never been observed live");

    expect(
      deriveChannelReception(evidence({ endpoint: { state: "idle", transport: "codex_exec", sessionId: "sess.tesla", lastSeenAt: null } })),
    ).toMatchObject({ state: "ready_to_receive", listening: false });
  });

  test("requires matching session membership and rejects missing or foreign-session endpoints", () => {
    const noSession = deriveChannelReception(evidence({ attachedSessionId: null, endpoint: null }));
    expect(noSession).toMatchObject({ state: "waiting_for_agent", listening: false });
    expect(noSession.detail).toContain("no agent session has redeemed");

    const noEndpoint = deriveChannelReception(evidence({ endpoint: null }));
    expect(noEndpoint).toMatchObject({ state: "unavailable", listening: false });
    expect(noEndpoint.detail).toContain("no registered endpoint");

    const foreignSession = deriveChannelReception(
      evidence({
        attachedSessionId: "sess.tesla",
        endpoint: { state: "working", transport: "claude_stream_json", sessionId: "sess.other", lastSeenAt: NOW },
      }),
    );
    expect(foreignSession).toMatchObject({ state: "disconnected", listening: false });
    expect(foreignSession.detail).toContain("sess.other");

    const unredeemedWithLiveEndpoint = deriveChannelReception(
      evidence({
        attachedSessionId: null,
        endpoint: { state: "working", transport: "claude_stream_json", sessionId: "sess.tesla", lastSeenAt: NOW },
      }),
    );
    expect(unredeemedWithLiveEndpoint).toMatchObject({ state: "waiting_for_agent", listening: false });
    expect(unredeemedWithLiveEndpoint.detail).toContain("not redeemed an invitation");
  });
});
