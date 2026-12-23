import { describe, expect, test } from "bun:test";

import { classifySendInteraction } from "./send-interaction.ts";

describe("classifySendInteraction", () => {
  test("directed sends are eligible for tracked work", () => {
    expect(classifySendInteraction({ targetLabel: "hudson", body: "review the parser" })).toBe("work");
    expect(classifySendInteraction({ targetLabel: "session:abc123", body: "continue" })).toBe("work");
    expect(classifySendInteraction({ targetLabel: "alias:review", body: "take another pass" })).toBe("work");
  });

  test("refs are replies, never new work", () => {
    expect(classifySendInteraction({
      targetLabel: "ref:7f3a9c21",
      targetRef: "7f3a9c21",
      body: "here is the answer",
    })).toBe("message");
  });

  test("channels and broadcast are message-only", () => {
    expect(classifySendInteraction({ targetLabel: "hudson", channel: "triage", body: "x" })).toBe("message");
    expect(classifySendInteraction({ targetLabel: "channel:triage", body: "x" })).toBe("message");
    expect(classifySendInteraction({ targetLabel: "broadcast", body: "x" })).toBe("message");
  });

  test("a legacy [ask:...] completion body is a reply, never new work", () => {
    expect(classifySendInteraction({
      targetLabel: "hudson",
      body: "[ask:flt-abc123] the review found two issues",
    })).toBe("message");
  });

  test("a missing target stays message-only (body mentions never create work)", () => {
    expect(classifySendInteraction({ body: "@hudson build passed" })).toBe("message");
  });
});
