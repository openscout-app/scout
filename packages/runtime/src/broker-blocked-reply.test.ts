import { describe, expect, test } from "bun:test";
import type { FlightRecord } from "@openscout/protocol";
import { permissionWaitPatch, summarizePermissionBlocker } from "./broker-blocked-reply.js";

const baseFlight: FlightRecord = {
  id: "flt-1",
  invocationId: "inv-1",
  requesterId: "operator",
  targetAgentId: "worker",
  state: "running",
  metadata: { existing: true },
};

describe("summarizePermissionBlocker", () => {
  test("summarizes command approvals as non-auth permission blockers", () => {
    expect(summarizePermissionBlocker({
      text: "Run command",
      view: {
        view: "turn.approve.command",
        command: "gh repo view example/repo --json name",
        summary: "View repository metadata",
      },
    })).toEqual({
      summary: "Bash: gh repo view example/repo --json name",
      auth: false,
    });
  });

  test("classifies CLI sign-in commands as auth blockers", () => {
    expect(summarizePermissionBlocker({
      text: "Run command",
      view: {
        view: "turn.approve.command",
        command: "gh auth login --web",
      },
    })).toEqual({
      summary: "Bash: gh auth login --web",
      auth: true,
    });

    expect(summarizePermissionBlocker({
      text: "Approve command: wrangler login",
    })).toEqual({
      summary: "Approve command: wrangler login",
      auth: true,
    });
  });

  test("summarizes edit and tool approvals cleanly", () => {
    expect(summarizePermissionBlocker({
      text: "Edit",
      view: {
        view: "turn.approve.edit",
        summary: "Update config",
        files: [{ path: "src/config.ts" }],
      },
    })).toEqual({
      summary: "Edit: src/config.ts",
      auth: false,
    });

    expect(summarizePermissionBlocker({
      text: "Tool call",
      view: {
        view: "turn.approve.tool",
        tool: "mcp__github__create_pr",
        summary: "Open pull request",
      },
    })).toEqual({
      summary: "mcp__github__create_pr: Open pull request",
      auth: false,
    });
  });
});

describe("permissionWaitPatch", () => {
  test("sets structured waitingOn and permission metadata on waiting, then clears on running", () => {
    const waitingPatch = permissionWaitPatch(baseFlight, "waiting", "permission-42", "operator", 12345, {
      auth: true,
      summary: "Bash: gh auth login",
      version: "ver-9",
      sessionId: "sess-abc",
      harness: "claude",
      actionUrl: "https://github.com/login/device",
    });
    expect(waitingPatch).toMatchObject({
      state: "waiting",
      summary: "Waiting on sign-in: Bash: gh auth login",
      metadata: {
        waitingOn: {
          kind: "auth",
          summary: "Bash: gh auth login",
          requestRef: "permission-42",
          actionUrl: "https://github.com/login/device",
          since: 12345,
        },
        permissionRequestId: "permission-42",
        permissionVersion: "ver-9",
        permissionSummary: "Bash: gh auth login",
        permissionSessionId: "sess-abc",
        waitingOnPermission: true,
        nextMoveOwnerId: "operator",
      },
    });

    const waitingFlight: FlightRecord = {
      ...baseFlight,
      state: "waiting",
      summary: waitingPatch.summary,
      metadata: { ...baseFlight.metadata, ...waitingPatch.metadata },
    };
    const runningPatch = permissionWaitPatch(waitingFlight, "running", null, "operator", 12399);
    expect(runningPatch).toEqual({
      state: "running",
      summary: "Permission wait resolved; continuing live session.",
      metadata: {
        permissionRequestId: null,
        permissionVersion: null,
        permissionSummary: null,
        permissionSessionId: null,
        waitingOnPermission: false,
        nextMoveOwnerId: null,
        waitingOn: undefined,
      },
    });
  });
});
