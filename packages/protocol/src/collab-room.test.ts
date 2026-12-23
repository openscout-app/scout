import { describe, expect, test } from "bun:test";
import {
  COLLAB_CAPABILITIES,
  ROOM_PRESENCE_SCHEMA,
  normalizeCollabPinBody,
  parseCollabAnchor,
  parseRoomPresenceClientFrame,
  pickPresenceColor,
} from "./collab-room.js";

describe("collab-room protocol", () => {
  test("defines non-conflated capabilities", () => {
    expect(COLLAB_CAPABILITIES).toEqual([
      "view",
      "presence",
      "comment",
      "interact",
      "propose",
      "prompt",
      "publish",
      "admin",
    ]);
  });

  test("validates room presence client frames and rejects out-of-range coordinates", () => {
    expect(
      parseRoomPresenceClientFrame({
        type: "hello",
        schema: ROOM_PRESENCE_SCHEMA,
        tabIncarnation: "tab-1",
        frameId: "frame-demo",
        displayName: "Maya",
      }),
    ).toEqual({
      type: "hello",
      schema: ROOM_PRESENCE_SCHEMA,
      tabIncarnation: "tab-1",
      frameId: "frame-demo",
      displayName: "Maya",
    });

    expect(
      parseRoomPresenceClientFrame({
        type: "hello",
        schema: "wrong/v0",
        tabIncarnation: "tab-1",
        frameId: "frame-demo",
      }),
    ).toBeNull();

    expect(
      parseRoomPresenceClientFrame({
        type: "update",
        frameId: "frame-demo",
        pointer: { containerId: "stage", normX: 0.42123, normY: 0.875 },
        cursorChat: " look here ",
        activity: "typing",
      }),
    ).toEqual({
      type: "update",
      frameId: "frame-demo",
      pointer: { containerId: "stage", normX: 0.4212, normY: 0.875 },
      cursorChat: "look here",
      activity: "typing",
    });

    expect(
      parseRoomPresenceClientFrame({
        type: "update",
        frameId: "frame-demo",
        pointer: { containerId: "stage", normX: 1.05, normY: 0.5 },
      }),
    ).toBeNull();

    expect(
      parseRoomPresenceClientFrame({
        type: "pulse",
        frameId: "frame-demo",
        containerId: "stage",
        normX: -0.01,
        normY: 0.5,
      }),
    ).toBeNull();

    expect(
      parseRoomPresenceClientFrame({
        type: "pulse",
        frameId: "frame-demo",
        containerId: "demo-stage",
        normX: 0.88,
        normY: 0.21,
        action: "click",
        targetId: "variant-expanded",
        label: "Expanded",
      }),
    ).toEqual({
      type: "pulse",
      frameId: "frame-demo",
      containerId: "demo-stage",
      normX: 0.88,
      normY: 0.21,
      action: "click",
      targetId: "variant-expanded",
      label: "Expanded",
    });

    expect(
      parseRoomPresenceClientFrame({
        type: "pulse",
        frameId: "frame-demo",
        containerId: "demo-stage",
        normX: 0.5,
        normY: 0.5,
        action: "teleport",
      }),
    ).toBeNull();

    expect(
      parseRoomPresenceClientFrame({
        type: "lane.update",
        voiceMode: "drafting",
        lane: {
          laneId: "lane-art",
          revision: 3,
          content: "Keep the SQLite fallback",
          contentSha256: "abc123",
          activity: "dictating",
          shared: true,
        },
      }),
    ).toEqual({
      type: "lane.update",
      voiceMode: "drafting",
      lane: {
        laneId: "lane-art",
        revision: 3,
        content: "Keep the SQLite fallback",
        contentSha256: "abc123",
        activity: "dictating",
        shared: true,
      },
    });

    expect(
      parseRoomPresenceClientFrame({
        type: "floor.set",
        action: "take",
      }),
    ).toEqual({ type: "floor.set", action: "take" });

    expect(
      parseRoomPresenceClientFrame({
        type: "floor.set",
        action: "pass",
      }),
    ).toBeNull();

    expect(
      parseRoomPresenceClientFrame({
        type: "floor.set",
        action: "pass",
        targetPrincipalId: "acct_maya",
      }),
    ).toEqual({ type: "floor.set", action: "pass", targetPrincipalId: "acct_maya" });

    expect(
      parseRoomPresenceClientFrame({
        type: "follow",
        targetPrincipalId: "acct_art",
      }),
    ).toEqual({ type: "follow", targetPrincipalId: "acct_art" });

    expect(
      parseRoomPresenceClientFrame({
        type: "follow",
        targetPrincipalId: null,
      }),
    ).toEqual({ type: "follow", targetPrincipalId: null });
  });

  test("validates discriminated collab anchors across all six surfaces", () => {
    expect(
      parseCollabAnchor({
        surface: "demo",
        frameId: "frame-demo",
        revision: "rev-1",
        route: "/checkout",
        selector: "#submit-btn",
        containerId: "demo-stage",
        normX: 0.5,
        normY: 0.25,
      }),
    ).toEqual({
      surface: "demo",
      frameId: "frame-demo",
      revision: "rev-1",
      route: "/checkout",
      selector: "#submit-btn",
      containerId: "demo-stage",
      normX: 0.5,
      normY: 0.25,
    });

    expect(
      parseCollabAnchor({
        surface: "canvas",
        frameId: "frame-canvas",
        revision: "rev-1",
        objectId: "card-a",
        normX: 0.2,
        normY: 0.3,
      }),
    ).not.toBeNull();

    // canvas requires normX and normY
    expect(
      parseCollabAnchor({
        surface: "canvas",
        frameId: "frame-canvas",
        revision: "rev-1",
        objectId: "card-a",
      }),
    ).toBeNull();

    expect(
      parseCollabAnchor({
        surface: "diff",
        frameId: "frame-diff",
        revision: "rev-2",
        filePath: "src/index.ts",
        hunkFingerprint: "h1",
        line: 42,
        side: "new",
      }),
    ).not.toBeNull();

    expect(
      parseCollabAnchor({
        surface: "session",
        frameId: "frame-session",
        sessionId: "sess-1",
        seq: 12,
        turnId: "turn-4",
      }),
    ).not.toBeNull();

    expect(normalizeCollabPinBody("   ")).toBeNull();
    expect(normalizeCollabPinBody("  Check spacing here  ")).toBe("Check spacing here");
    expect(pickPresenceColor("acct_art")).toBe(pickPresenceColor("acct_art"));
  });
});
