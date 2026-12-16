import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TerminalSurface } from "@openscout/protocol";
import { isEphemeralControlEvent } from "@openscout/protocol";

import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import {
  intakeTerminalSession,
  mergeTerminalSurfaces,
  parseTerminalSessionIntakeInput,
  terminalSessionUpsertedEvent,
} from "./terminal-session-intake.js";

const tmux: TerminalSurface = {
  backend: "tmux",
  sessionName: "scout-tmux-demo",
  paneId: null,
  attachCommand: ["tmux", "attach", "-t", "scout-tmux-demo"],
  observeCommand: null,
  relay: { backend: "tmux", sessionName: "scout-tmux-demo", tmuxSession: "scout-tmux-demo" },
  state: "live",
};

const zellij: TerminalSurface = {
  backend: "zellij",
  sessionName: "scout-zj-demo",
  paneId: "terminal_0",
  attachCommand: ["env", "ZELLIJ_SOCKET_DIR=/tmp/z", "zellij", "attach", "scout-zj-demo"],
  observeCommand: ["env", "ZELLIJ_SOCKET_DIR=/tmp/z", "zellij", "watch", "scout-zj-demo"],
  relay: { backend: "zellij", sessionName: "scout-zj-demo", zellijSession: "scout-zj-demo" },
  state: "live",
  socketDir: "/tmp/z",
};

const dirs: string[] = [];
function openStore(): SQLiteControlPlaneStore {
  const dir = mkdtempSync(join(tmpdir(), "terminal-session-intake-"));
  dirs.push(dir);
  return new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("terminal session intake", () => {
  test("merges rematerialized surfaces without duplicating backend sessions", () => {
    const updated = {
      ...tmux,
      attachCommand: ["tmux", "attach-session", "-t", "scout-tmux-demo"],
      state: "detached" as const,
    };

    expect(mergeTerminalSurfaces([tmux], updated)).toEqual([updated]);
    expect(mergeTerminalSurfaces([tmux], zellij).map((surface) => surface.backend)).toEqual(["tmux", "zellij"]);
  });

  test("keeps one row per harness session and adds each new surface to it", () => {
    const store = openStore();
    try {
      const input = { harness: "claude", sourceSessionId: "s-1", cwd: "/work", resumeCommand: "claude --resume s-1" };
      const first = intakeTerminalSession(store, { ...input, surface: tmux }, { source: "scout-cli" });
      const second = intakeTerminalSession(store, { ...input, surface: zellij });

      expect(second.id).toBe(first.id);
      expect(second.surfaces.map((surface) => surface.backend)).toEqual(["tmux", "zellij"]);
      expect(second.metadata).toMatchObject({ source: "scout-runtime", updatedBy: "session_intake" });
      expect(store.listTerminalSessions({ harness: "claude" })).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("names the field an intake request is missing", () => {
    const body = { harness: "claude", sourceSessionId: "s-1", cwd: "/work", resumeCommand: "x", surface: tmux };
    expect(parseTerminalSessionIntakeInput(body)).toMatchObject({ harness: "claude", sourceSessionId: "s-1" });
    expect(() => parseTerminalSessionIntakeInput({ ...body, harness: " " })).toThrow("harness is required");
    expect(() => parseTerminalSessionIntakeInput({ ...body, surface: undefined })).toThrow("surface is required");
    expect(() => parseTerminalSessionIntakeInput({ ...body, surface: { ...tmux, attachCommand: "tmux" } }))
      .toThrow("surface.attachCommand is required");
  });

  test("announces a change with an ephemeral event that carries only the row's keys", () => {
    const store = openStore();
    try {
      const record = intakeTerminalSession(store, {
        harness: "codex",
        sourceSessionId: "s-2",
        cwd: "/work",
        resumeCommand: "codex resume s-2",
        surface: tmux,
      });
      const event = terminalSessionUpsertedEvent(record, "operator");

      expect(isEphemeralControlEvent(event)).toBe(true);
      expect(event).toMatchObject({
        kind: "terminal_session.upserted",
        actorId: "operator",
        ts: record.updatedAt,
        payload: { id: record.id, harness: "codex", sourceSessionId: "s-2", updatedAt: record.updatedAt },
      });
    } finally {
      store.close();
    }
  });
});
