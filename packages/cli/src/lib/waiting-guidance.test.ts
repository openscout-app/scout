import { describe, expect, test } from "bun:test";

import type { ScoutFlightRecord } from "./core/broker/transport.ts";
import { permissionDecideCommand, refusalDetailLines, waitingDetailLines, waitingNextStep } from "./waiting-guidance.ts";

const flight = (metadata: Record<string, unknown>, state = "waiting"): ScoutFlightRecord =>
  ({ id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state, metadata });
const permission = (extra: Record<string, unknown> = {}, waitingOn: Record<string, unknown> = {}) => flight({
  permissionRequestId: "permission-1", permissionVersion: "v-1", permissionSummary: "Bash: npm publish", permissionDecisions: ["once", "deny"],
  waitingOn: { kind: "permission", summary: "Bash: npm publish", requestRef: "permission-1", since: 1, ...waitingOn }, ...extra,
});

describe("waiting guidance", () => {
  test("a permission wait names the request, its version, its decisions and who answers", () => {
    expect(waitingDetailLines(permission())).toEqual([
      "Waiting on: permission (permission-1) — Bash: npm publish",
      "Permission request: permission-1 · version v-1 · offers once, deny",
    ]);
    expect(waitingNextStep(permission())).toBe("Only the operator can answer permission request permission-1 (Bash: npm publish): "
      + "in Scout, or on the session's machine with `scout permissions decide permission-1 --version v-1 --decision <once|deny>`.");
  });

  test("a sign-in prompt says to allow it, then where to sign in", () => {
    const url = "https://example.com/login";
    const auth = permission({ permissionAuth: true, permissionActionUrl: url }, { kind: "auth", actionUrl: url });
    expect(waitingDetailLines(auth)).toContain(`Action URL: ${url}`);
    expect(waitingNextStep(auth)).toMatch(/^Sign-in needed\. Only the operator can allow request permission-1.*Then they sign in at https:\/\/example\.com\/login\.$/);
    expect(waitingNextStep(permission({ permissionAuth: true }, { kind: "auth" }))).toContain("Then they finish the sign-in it starts.");
  });

  test("a blocked reply is answered with a follow-up on the same task", () => {
    const blocked = (kind: string, extra: Record<string, unknown> = {}) =>
      waitingNextStep(flight({ waitingOn: { kind, summary: "Which branch?", since: 1, replyMessageId: "msg-1", ...extra } }));
    expect(blocked("question")).toContain('scout ask --ref inv-1 "<answer>"');
    expect(blocked("review")).toContain('scout ask --ref inv-1 "<verdict>"');
    expect(blocked("auth", { actionUrl: "https://example.com/login" }))
      .toBe('Sign-in needed (Which branch?). Ask the operator to sign in at https://example.com/login, then tell the agent with `scout ask --ref inv-1 "Signed in"`.');
  });

  test("a flight an older runtime wrote still says what it can, and a running one says nothing", () => {
    const old = flight({ permissionRequestId: "permission-1", waitingOn: { kind: "permission", summary: "Waiting on permission", requestRef: "permission-1", since: 1 } });
    expect(waitingNextStep(old)).toContain("scout permissions decide permission-1 --decision <once|project|deny>");
    expect(waitingNextStep(flight({}))).toBe("The flight is waiting. Unblock it.");
    expect(waitingDetailLines({ ...permission(), state: "running" })).toEqual([]);
  });

  test("a call the agent was refused is named on the flight, whatever its state", () => {
    const refusal = { tool: "WebSearch", reason: "The operator denied this from Scout.", refusedBy: "operator", at: 1, count: 1 };
    expect(refusalDetailLines(flight({ permissionRefusals: [refusal, { ...refusal, tool: "Write", count: 3 }] }, "completed"))).toEqual([
      "Refused call: WebSearch. The operator denied this from Scout.", "Refused call: Write (3 times). The operator denied this from Scout.",
    ]);
    expect(refusalDetailLines(flight({}, "completed"))).toEqual([]);
  });

  test("the command is safe to paste and offers only what it can send", () => {
    expect(permissionDecideCommand({ requestId: "p; rm -rf 'x'", version: "a b", decisions: ["deny"] }))
      .toBe("scout permissions decide 'p; rm -rf '\\''x'\\''' --version 'a b' --decision deny");
    expect(permissionDecideCommand({ requestId: "p", decisions: ["user"] })).toBeNull();
  });
});
