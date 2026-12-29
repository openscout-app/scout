import { describe, expect, test } from "bun:test";

import {
  extractHubCommandIdempotencyKey,
  HUB_ARTIFACT_FORMATS,
  HUB_COMMAND_KINDS,
  HUB_EVENT_KINDS,
  HUB_MAX_BLOB_BYTES,
  HUB_MAX_DIFF_PATCH_BYTES,
  HUB_MAX_IDEMPOTENCY_KEY_LENGTH,
  HUB_MAX_REVISION_BYTES,
  isHubArtifactFormat,
  isHubCommandKind,
  isHubEventKind,
  isHubIdempotencyKey,
} from "./session-hub.js";

describe("session-hub protocol contract", () => {
  test("exports exact byte limits", () => {
    expect(HUB_MAX_BLOB_BYTES).toBe(10 * 1024 * 1024);
    expect(HUB_MAX_REVISION_BYTES).toBe(25 * 1024 * 1024);
    expect(HUB_MAX_DIFF_PATCH_BYTES).toBe(256 * 1024);
  });

  test("validates all canonical event kinds, artifact formats, and command kinds", () => {
    expect(HUB_EVENT_KINDS).toEqual([
      "session.upsert",
      "session.status",
      "runner.connected",
      "runner.disconnected",
      "turn.user",
      "turn.assistant_delta",
      "turn.assistant",
      "tool.start",
      "tool.end",
      "turn.done",
      "permission.requested",
      "permission.resolved",
      "artifact.ready",
      "git.updated",
      "comment.added",
    ]);
    for (const kind of HUB_EVENT_KINDS) {
      expect(isHubEventKind(kind)).toBe(true);
    }
    expect(isHubEventKind("unknown.event")).toBe(false);

    expect(HUB_ARTIFACT_FORMATS).toEqual([
      "image",
      "video",
      "html",
      "markdown",
      "arc",
      "diff",
      "document",
    ]);
    for (const fmt of HUB_ARTIFACT_FORMATS) {
      expect(isHubArtifactFormat(fmt)).toBe(true);
    }
    expect(isHubArtifactFormat("binary")).toBe(false);

    expect(HUB_COMMAND_KINDS).toEqual(["turn.send", "permission.decide", "cancel"]);
    for (const kind of HUB_COMMAND_KINDS) {
      expect(isHubCommandKind(kind)).toBe(true);
    }
    expect(isHubCommandKind("shell.exec")).toBe(false);
  });

  test("validates and extracts command idempotency keys consistently", () => {
    expect(HUB_MAX_IDEMPOTENCY_KEY_LENGTH).toBe(256);
    expect(isHubIdempotencyKey("idem_req-123:abc")).toBe(true);
    expect(isHubIdempotencyKey("x".repeat(256))).toBe(true);
    expect(isHubIdempotencyKey("")).toBe(false);
    expect(isHubIdempotencyKey("has space")).toBe(false);
    expect(isHubIdempotencyKey("bad\nkey")).toBe(false);
    expect(isHubIdempotencyKey("x".repeat(257))).toBe(false);
    expect(isHubIdempotencyKey(42)).toBe(false);

    expect(extractHubCommandIdempotencyKey({ payload: { text: "hi" } })).toEqual({ valid: true });
    expect(
      extractHubCommandIdempotencyKey({ idempotencyKey: "k_1", payload: { text: "hi" } }),
    ).toEqual({ valid: true, key: "k_1" });
    expect(
      extractHubCommandIdempotencyKey({ payload: { text: "hi", idempotencyKey: "k_2" } }),
    ).toEqual({ valid: true, key: "k_2" });
    expect(
      extractHubCommandIdempotencyKey({
        idempotencyKey: "k_same",
        payload: { text: "hi", idempotencyKey: "k_same" },
      }),
    ).toEqual({ valid: true, key: "k_same" });
    expect(
      extractHubCommandIdempotencyKey({
        idempotencyKey: "k_top",
        payload: { text: "hi", idempotencyKey: "k_nested" },
      }),
    ).toEqual({ valid: false });
    expect(
      extractHubCommandIdempotencyKey({ idempotencyKey: "bad\nkey", payload: { text: "hi" } }),
    ).toEqual({ valid: false });
  });
});
