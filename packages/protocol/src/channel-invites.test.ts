import { describe, expect, test } from "bun:test";

import {
  CHANNEL_INVITE_SCOPE,
  CHANNEL_INVITES_METADATA_KEY,
  channelInvitePublicView,
  channelInviteState,
  evaluateChannelInviteRedemption,
  findChannelInviteByTokenHash,
  readChannelInvites,
  type ChannelInviteRecord,
  type ChannelInviteRedemption,
  type ChannelInviteRejectionReason,
} from "./channel-invites.js";

const NOW = 1_700_000_000_000;

const redemption = (overrides: Partial<ChannelInviteRedemption> = {}): ChannelInviteRedemption => ({
  id: "inv-red-1",
  actorId: "session-tesla",
  agentId: "agent-tesla",
  sessionId: "sess.tesla",
  redeemedAt: NOW - 1_000,
  ...overrides,
});

const invite = (overrides: Partial<ChannelInviteRecord> = {}): ChannelInviteRecord => ({
  id: "inv-1",
  channelId: "chn-room",
  scope: CHANNEL_INVITE_SCOPE,
  tokenHash: "ABCDEF",
  tokenHint: "abcd",
  createdAt: NOW - 10_000,
  createdByActorId: "operator",
  expiresAt: null,
  maxRedemptions: null,
  route: {
    authorityNodeId: "node-1",
    host: "host-a.scout.local",
    baseUrl: "http://host-a.scout.local",
    reachability: "lan",
  },
  redemptions: [],
  ...overrides,
});

describe("channel invitations", () => {
  test("channelInviteState derives active, expired, revoked, and exhausted states", () => {
    expect(channelInviteState(invite(), NOW)).toBe("active");
    expect(channelInviteState(invite({ expiresAt: NOW }), NOW)).toBe("expired");
    expect(channelInviteState(invite({ expiresAt: NOW + 1 }), NOW)).toBe("active");
    expect(channelInviteState(invite({ revokedAt: NOW - 5 }), NOW)).toBe("revoked");
    expect(channelInviteState(invite({ maxRedemptions: 1, redemptions: [redemption()] }), NOW)).toBe("exhausted");
  });

  test("evaluateChannelInviteRedemption accepts first redemption and idempotent retries by actor or session", () => {
    expect(
      evaluateChannelInviteRedemption({
        invite: invite(),
        request: { actorId: "session-tesla", sessionId: "sess.tesla" },
        nowMs: NOW,
      }),
    ).toEqual({ ok: true, existing: null });

    const original = redemption();
    expect(
      evaluateChannelInviteRedemption({
        invite: invite({ maxRedemptions: 1, redemptions: [original] }),
        request: { actorId: "session-tesla", sessionId: "sess.tesla" },
        nowMs: NOW,
      }),
    ).toEqual({ ok: true, existing: original });

    const renamed = redemption({ actorId: "session-old" });
    expect(
      evaluateChannelInviteRedemption({
        invite: invite({ maxRedemptions: 1, redemptions: [renamed] }),
        request: { actorId: "session-new", sessionId: "sess.tesla" },
        nowMs: NOW,
      }),
    ).toEqual({ ok: true, existing: renamed });
  });

  test("evaluateChannelInviteRedemption refuses revoked, exhausted, expired, mismatched, and anonymous requests", () => {
    const revoked = evaluateChannelInviteRedemption({
      invite: invite({ revokedAt: NOW - 1, redemptions: [redemption()] }),
      request: { actorId: "session-tesla", sessionId: "sess.tesla" },
      nowMs: NOW,
    });
    expect(revoked).toEqual({ ok: false, rejection: { reason: "revoked", message: "This invitation was revoked." } });

    const refusalCases: Array<[ChannelInviteRecord, Parameters<typeof evaluateChannelInviteRedemption>[0]["request"], ChannelInviteRejectionReason]> = [
      [invite({ maxRedemptions: 1, redemptions: [redemption()] }), { actorId: "session-curie", sessionId: "sess.curie" }, "exhausted"],
      [invite({ expiresAt: NOW - 1 }), { actorId: "session-curie" }, "expired"],
      [invite(), { actorId: "session-curie", channelId: "chn-other" }, "channel_mismatch"],
      [invite(), { actorId: "session-curie", scope: "project_write" }, "scope_mismatch"],
      [invite(), { actorId: "  " }, "missing_identity"],
    ];

    for (const [record, request, expectedReason] of refusalCases) {
      const outcome = evaluateChannelInviteRedemption({ invite: record, request, nowMs: NOW });
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.rejection.reason).toBe(expectedReason);
    }
  });

  test("token storage round-trips metadata safely, looks up digests case-insensitively, and hides digests in public views", () => {
    const record = invite();
    expect(readChannelInvites({ [CHANNEL_INVITES_METADATA_KEY]: [record] })).toEqual([record]);
    expect(readChannelInvites(undefined)).toEqual([]);
    expect(readChannelInvites({ [CHANNEL_INVITES_METADATA_KEY]: "nope" })).toEqual([]);
    expect(readChannelInvites({ [CHANNEL_INVITES_METADATA_KEY]: [{ id: "x" }] })).toEqual([]);

    expect(findChannelInviteByTokenHash([record], "abcdef")).toBe(record);
    expect(findChannelInviteByTokenHash([record], "beef")).toBeNull();
    expect(findChannelInviteByTokenHash([record], "   ")).toBeNull();

    const view = channelInvitePublicView(record, NOW);
    expect(JSON.stringify(view)).not.toContain("ABCDEF");
    expect(view).toMatchObject({
      tokenHint: "abcd",
      state: "active",
      redemptionCount: 0,
      createdByActorId: record.createdByActorId,
    });
  });
});
