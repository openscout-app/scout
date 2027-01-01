import { expect, test } from "bun:test";
import { completionReply, submittedCompletionReply } from "./completion.js";
import { flightPermissionRequest, projectFlightRecord, safeActionUrl, type FlightRecord } from "./invocations.js";

const base: FlightRecord = { id: "flt", invocationId: "inv", requesterId: "operator", targetAgentId: "agent", state: "waiting" };

test("a waiting flight projects a typed waitingOn and its latest session id", () => {
  const flight = projectFlightRecord({ ...base, metadata: {
    waitingOn: { kind: "permission", summary: "Waiting on permission", requestRef: "permission-1", since: 5 },
    sessionTrace: [
      { sessionId: "old", startedAt: 1, lastAcknowledgedAt: 1 },
      { sessionId: "current", startedAt: 2, lastAcknowledgedAt: 3 },
    ],
  } });
  expect(flight.waitingOn).toEqual({ kind: "permission", summary: "Waiting on permission", requestRef: "permission-1", since: 5 });
  expect(flight.sessionId).toBe("current");
});

test("only a waiting flight carries waitingOn, and an unchanged flight is returned as is", () => {
  const running = { ...base, state: "running" as const, metadata: { waitingOn: { kind: "review", summary: "Diff", since: 1 } } };
  expect(projectFlightRecord(running).waitingOn).toBeUndefined();
  const plain = { ...base, state: "running" as const };
  expect(projectFlightRecord(plain)).toBe(plain);
  expect(projectFlightRecord({ ...base, waitingOn: { kind: "review", summary: "stale", since: 1 } }).waitingOn).toBeUndefined();
});

test("a blocked completion reply needs a valid waitingOn; a held final reads back as the final it was", () => {
  const identity = { invocationId: "inv", flightId: "flt", revision: 0 };
  expect(completionReply({ metadata: { completionReply: { ...identity, kind: "blocked", waitingOn: { kind: "question", summary: "Which branch?" } } } })).toBeDefined();
  expect(completionReply({ metadata: { completionReply: { ...identity, kind: "blocked" } } })).toBeUndefined();
  expect(completionReply({ metadata: { completionReply: { ...identity, kind: "blocked", outcome: "failed", waitingOn: { kind: "review", summary: "x" } } } })).toBeUndefined();
  expect(submittedCompletionReply({ ...identity, kind: "blocked", held: "final", waitingOn: { kind: "permission", summary: "Waiting on permission" } }))
    .toEqual({ ...identity, kind: "final" });
});

test("waitingOn supports auth blockers and validates safe actionUrl schemes", () => {
  const httpsAuth = projectFlightRecord({
    ...base,
    metadata: {
      waitingOn: {
        kind: "auth",
        summary: "Run gh auth login",
        requestRef: "permission-auth-1",
        actionUrl: "https://github.com/login/device",
        since: 10,
      },
    },
  });
  expect(httpsAuth.waitingOn).toEqual({
    kind: "auth",
    summary: "Run gh auth login",
    requestRef: "permission-auth-1",
    actionUrl: "https://github.com/login/device",
    since: 10,
  });

  const loopbackAuth = projectFlightRecord({
    ...base,
    metadata: {
      waitingOn: {
        kind: "auth",
        summary: "Finish local callback",
        actionUrl: "http://127.0.0.1:43120/auth/callback",
        since: 11,
      },
    },
  });
  expect(loopbackAuth.waitingOn?.actionUrl).toBe("http://127.0.0.1:43120/auth/callback");

  for (const unsafeUrl of ["javascript:alert(1)", "http://example.com/login", "file:///etc/passwd"]) {
    const rejected = projectFlightRecord({
      ...base,
      metadata: {
        waitingOn: {
          kind: "auth",
          summary: "Unsafe url",
          actionUrl: unsafeUrl,
          since: 12,
        },
      },
    });
    expect(rejected.waitingOn).toBeUndefined();
  }
});

test("safeActionUrl keeps the sign-in links people open and their public parameters", () => {
  for (const url of [
    "https://github.com/login/device",
    "https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH",
    "https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code&code_challenge=xyz&state=s1",
    "https://dash.example.com/cli/login?session_id=1&token_name=laptop&public_key=04ab",
    "http://127.0.0.1:8976/login",
    "http://localhost:8976/login",
    "http://[::1]:8976/login",
  ]) expect(safeActionUrl(url)).toBe(url);
});

test("safeActionUrl refuses other schemes, remote http and any URL that carries a credential", () => {
  for (const url of [
    "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.com/login", "http://example.com/login",
    "http://127.0.0.1.example.com/login", "http://localhost@example.com/login",
    "https://user:pass@example.com/login", "https://user@example.com/login",
    "https://example.com/login?access_token=abc", "https://example.com/login?accessToken=abc",
    "https://example.com/login#id_token=abc", "https://example.com/#/login?token=abc",
    "https://example.com/oauth/callback?code=abc&state=s1", "https://example.com/login?api-key=abc",
    "https://example.com/login?client_secret=abc", "https://example.com/login?X-Amz-Signature=abc",
    "https://example.com/login?next=https%3A%2F%2Fexample.com%2F%3Ftoken%3Dabc",
    "https://example.com/login?next=%E0%A4%A", `https://example.com/login/${"a".repeat(2100)}`, "not a url", "", undefined, 7,
  ]) expect(safeActionUrl(url)).toBeUndefined();
});

test("a waiting flight reads back the permission request that holds it", () => {
  const metadata = {
    permissionRequestId: "permission-1", permissionVersion: "v1", permissionSessionId: "session-1", permissionSummary: "Bash: gh auth login",
    permissionDecisions: ["once", "deny"], permissionAuth: true, permissionActionUrl: "https://github.com/login/device",
  };
  expect(flightPermissionRequest({ ...base, metadata })).toEqual({
    requestId: "permission-1", version: "v1", sessionId: "session-1", summary: "Bash: gh auth login",
    decisions: ["once", "deny"], auth: true, actionUrl: "https://github.com/login/device",
  });
  expect(flightPermissionRequest({ ...base, metadata: { permissionRequestId: "permission-1", permissionActionUrl: "http://example.com/login" } }))
    .toEqual({ requestId: "permission-1", auth: false });
  expect(flightPermissionRequest({ ...base, state: "running", metadata })).toBeUndefined();
  expect(flightPermissionRequest({ ...base, metadata: { permissionRequestId: null } })).toBeUndefined();
});
