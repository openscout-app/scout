import { describe, expect, test } from "bun:test";
import { flightPermissionRequest, projectFlightRecord, type FlightRecord, type MessageRecord } from "@openscout/protocol";
import { blockedFlight, permissionWaitPatch, resumedFlight, summarizePermissionBlocker } from "./broker-blocked-reply.js";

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

  test("keeps the sign-in URL an auth prompt shows, and only then", () => {
    expect(summarizePermissionBlocker({
      text: "Enter the code ABCD-1234 at https://example.com/device",
    })).toMatchObject({ auth: true, actionUrl: "https://example.com/device" });
    expect(summarizePermissionBlocker({
      text: "Run command",
      view: { view: "turn.approve.command", command: "curl https://example.com/login" },
    })).toEqual({ summary: "Bash: curl https://example.com/login", auth: false });
  });

  test("takes secrets out of the summary", () => {
    const { summary } = summarizePermissionBlocker({
      view: { view: "turn.approve.command", command: "DEPLOY_TOKEN=hunter2value deploy --password swordfish1" },
    });
    expect(summary).toContain("deploy");
    expect(summary).not.toMatch(/hunter2value|swordfish1/);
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
      decisions: ["once", "deny"],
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
    expect(flightPermissionRequest(waitingFlight)).toEqual({
      requestId: "permission-42", version: "ver-9", sessionId: "sess-abc", decisions: ["once", "deny"],
      summary: "Bash: gh auth login", auth: true, actionUrl: "https://github.com/login/device",
    });
    const runningPatch = permissionWaitPatch(waitingFlight, "running", null, "operator", 12399);
    expect(runningPatch).toEqual({
      state: "running",
      summary: "Permission wait resolved; continuing live session.",
      metadata: {
        permissionRequestId: null,
        permissionVersion: null,
        permissionSummary: null,
        permissionSessionId: null,
        permissionDecisions: null,
        permissionAuth: null,
        permissionActionUrl: null,
        waitingOnPermission: false,
        nextMoveOwnerId: null,
        waitingOn: undefined,
      },
    });
  });
});

describe("an auth blocker an agent reports", () => {
  const reply = (body: string, waitingOn: Record<string, unknown>) => ({
    id: "msg-1", conversationId: "chn", actorId: "worker", originNodeId: "node", class: "agent", body, visibility: "private", policy: "durable", createdAt: 9,
    metadata: { completionReply: { invocationId: "inv-1", flightId: "flt-1", revision: 0, kind: "blocked", waitingOn } },
  }) as MessageRecord;

  test("carries the sign-in URL from the device-login output it quotes", () => {
    const body = "Sign-in needed\nEnter code ABCD-1234 at https://example.com/login/device";
    expect(blockedFlight(baseFlight, reply(body, { kind: "auth", summary: "Sign-in needed" }))?.metadata?.waitingOn)
      .toMatchObject({ kind: "auth", actionUrl: "https://example.com/login/device", replyMessageId: "msg-1" });
    expect(blockedFlight(baseFlight, reply(body, { kind: "question", summary: "Which one?" }))?.metadata?.waitingOn)
      .not.toHaveProperty("actionUrl");
  });

  test("stays while an unrelated permission prompt opens and settles", () => {
    const blocked = blockedFlight(baseFlight, reply("Sign in first", { kind: "auth", summary: "Sign in first" }))!;
    const apply = (flight: FlightRecord, patch: ReturnType<typeof permissionWaitPatch>) =>
      projectFlightRecord({ ...flight, state: patch.state, metadata: { ...flight.metadata, ...patch.metadata } } as FlightRecord);
    const prompted = apply(blocked, permissionWaitPatch(blocked, "waiting", "permission-1", "operator", 10, { summary: "Bash: ls", version: "v" }));
    expect(prompted.waitingOn).toMatchObject({ kind: "auth", summary: "Sign in first" });
    expect(flightPermissionRequest(prompted)).toMatchObject({ requestId: "permission-1", summary: "Bash: ls", auth: false });
    const settled = apply(prompted, permissionWaitPatch(prompted, "running", null, "operator", 11));
    expect(settled).toMatchObject({ state: "waiting", waitingOn: { kind: "auth", summary: "Sign in first" } });
  });

  test("a progress reply while a sign-in prompt is open puts that prompt back, with its URL", () => {
    const url = "https://example.com/login/device";
    const patch = permissionWaitPatch(baseFlight, "waiting", "permission-1", "operator", 1, { summary: "Bash: npm login", version: "v", auth: true, actionUrl: url });
    const prompted = { ...baseFlight, state: "waiting", metadata: { ...baseFlight.metadata, ...patch.metadata } } as FlightRecord;
    const blocked = blockedFlight(prompted, reply("Which registry?", { kind: "question", summary: "Which registry?" }))!;
    const progress = reply("Still going", {});
    progress.metadata = { completionReply: { invocationId: "inv-1", flightId: "flt-1", revision: 0, kind: "progress" } };
    expect(resumedFlight(blocked, progress)).toMatchObject({ state: "waiting",
      metadata: { waitingOn: { kind: "auth", summary: "Bash: npm login", requestRef: "permission-1", actionUrl: url } } });
  });
});
