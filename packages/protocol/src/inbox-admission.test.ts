import { describe, expect, test } from "bun:test";

import {
  admitInboxDelivery,
  effectiveInboxMode,
  inboxAllowList,
  type InboxAdmissionInput,
  type InboxFlightFacts,
} from "./inbox-admission.js";

const recipient = { id: "private-session", mode: "replies" as const, ownerId: "operator" };
const asked: InboxFlightFacts = { id: "flt-1", requesterId: "private-session", targetAgentId: "worker", state: "running" };

function input(overrides: Partial<InboxAdmissionInput> = {}): InboxAdmissionInput {
  return { recipient, senderId: "worker", operatorId: "operator", senderCanDiscover: true, ...overrides };
}

describe("inbox mode", () => {
  test("absent or unknown mode is open, so existing agents and sessions are unchanged", () => {
    expect(effectiveInboxMode({})).toBe("open");
    expect(effectiveInboxMode({ agent: { metadata: { inboxMode: "closed" } } })).toBe("open");
    expect(admitInboxDelivery(input({ recipient: { id: "agent", mode: "open" }, senderId: "anyone" })))
      .toEqual({ admit: true, via: "open", spendsCredit: false });
  });

  test("a session endpoint can tighten its card's mode but never loosen it", () => {
    expect(effectiveInboxMode({ agent: { metadata: {} }, endpoint: { metadata: { inboxMode: "replies" } } })).toBe("replies");
    expect(effectiveInboxMode({ agent: { metadata: { inboxMode: "replies" } }, endpoint: { metadata: { inboxMode: "open" } } })).toBe("replies");
  });

  test("the allow list keeps only actor ids", () => {
    expect(inboxAllowList({ inboxAllow: ["a", 3, "", "b"] })).toEqual(["a", "b"]);
    expect(inboxAllowList({ inboxAllow: "a" })).toEqual([]);
  });
});

describe("replies inbox", () => {
  test("refuses an unsolicited ask, and conceals the recipient from a sender that cannot discover it", () => {
    const refused = admitInboxDelivery(input({ senderId: "stranger" }));
    expect(refused).toMatchObject({ admit: false, code: "recipient_replies_only", conceal: false });
    expect(admitInboxDelivery(input({ senderId: "stranger", senderCanDiscover: false }))).toMatchObject({ admit: false, conceal: true });
  });

  test("an open flight the recipient asked is not a pass for a new ask from its target", () => {
    expect(admitInboxDelivery(input({ flight: asked }))).toMatchObject({ admit: false, code: "recipient_replies_only" });
  });

  test("operator, owner, self and the allow list pass", () => {
    expect(admitInboxDelivery(input({ senderId: "operator" }))).toMatchObject({ admit: true, via: "operator" });
    expect(admitInboxDelivery(input({ recipient: { ...recipient, ownerId: "guest-owner" }, senderId: "guest-owner" })))
      .toMatchObject({ admit: true, via: "owner" });
    expect(admitInboxDelivery(input({ senderId: "private-session" }))).toMatchObject({ admit: true, via: "self" });
    expect(admitInboxDelivery(input({ recipient: { ...recipient, allow: ["reviewer"] }, senderId: "reviewer" })))
      .toMatchObject({ admit: true, via: "allow" });
  });

  test("progress and blocked replies on an open asked flight spend nothing; the final spends the credit", () => {
    expect(admitInboxDelivery(input({ flight: asked, replyKind: "progress" }))).toEqual({ admit: true, via: "flight_credit", spendsCredit: false });
    expect(admitInboxDelivery(input({ flight: { ...asked, state: "waiting" }, replyKind: "blocked" })))
      .toEqual({ admit: true, via: "flight_credit", spendsCredit: false });
    expect(admitInboxDelivery(input({ flight: asked, replyKind: "final" }))).toEqual({ admit: true, via: "flight_credit", spendsCredit: true });
  });

  test("a spent credit refuses a second final but admits a replay of the first", () => {
    const spent = { ...asked, finalReplyMessageId: "msg-final" };
    expect(admitInboxDelivery(input({ flight: spent, replyKind: "final", messageId: "msg-final" })))
      .toEqual({ admit: true, via: "flight_credit", spendsCredit: false });
    expect(admitInboxDelivery(input({ flight: spent, replyKind: "final", messageId: "msg-other" })))
      .toMatchObject({ admit: false, code: "reply_credit_spent" });
    expect(admitInboxDelivery(input({ flight: spent, replyKind: "progress", messageId: "msg-late" })))
      .toMatchObject({ admit: false, code: "reply_credit_spent" });
  });

  test("a terminal flight holds no credit", () => {
    for (const state of ["completed", "failed", "cancelled"] as const) {
      expect(admitInboxDelivery(input({ flight: { ...asked, state }, replyKind: "final" })))
        .toMatchObject({ admit: false, code: "reply_credit_closed" });
    }
  });

  test("a reply credit binds to the flight's target, not to anyone who names the flight", () => {
    expect(admitInboxDelivery(input({ senderId: "bystander", flight: asked, replyKind: "final" })))
      .toMatchObject({ admit: false, code: "recipient_replies_only" });
  });

  test("the requester of a flight the recipient already works may follow up while it is open", () => {
    const working: InboxFlightFacts = { id: "flt-2", requesterId: "worker", targetAgentId: "private-session", state: "waiting" };
    expect(admitInboxDelivery(input({ flight: working }))).toMatchObject({ admit: true, via: "flight_party" });
    expect(admitInboxDelivery(input({ flight: { ...working, state: "completed" } }))).toMatchObject({ admit: false });
  });
});
