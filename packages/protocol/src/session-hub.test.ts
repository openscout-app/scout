import { describe, expect, test } from "bun:test";

import {
  HUB_ARTIFACT_FORMATS,
  HUB_COMMAND_KINDS,
  HUB_EVENT_KINDS,
  HUB_MAX_BLOB_BYTES,
  HUB_MAX_DIFF_PATCH_BYTES,
  HUB_MAX_REVISION_BYTES,
  isHubArtifactFormat,
  isHubCommandKind,
  isHubEventKind,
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
});
