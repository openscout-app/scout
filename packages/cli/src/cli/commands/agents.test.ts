import { describe, expect, test } from "bun:test";
import {
  AGENTS_CALL_OPERATION,
  AGENTS_CALL_REPLY_OPERATION,
  AGENTS_CALL_STATUS_OPERATION,
  type AgentsCallRecord,
} from "@openscout/runtime/operations";
import { parseOperationCliArgs } from "../operation-cli.ts";
import { formatAgentsCall, formatAgentsCallLine, takeBoardFlags } from "./agents.ts";

const now = 1_000_000;
const record: AgentsCallRecord = {
  id: "call-1", select: "team:studio", via: "direct", body: "Which branch?", windowSeconds: 600, limit: 50, dryRun: false,
  createdByActorId: "operator", createdAt: now, updatedAt: now, closesAt: now + 600_000, state: "open",
  summary: { matched: 3, pending: 1, replied: 1, silent: 0, skipped: 1 },
  agents: [
    { agentId: "a-builder", host: "mini", labels: [], state: "replied", reply: "On main,\nnot pushed.", followUps: [{ text: "Pushed.", at: now }] },
    { agentId: "b", host: "mini", labels: [], state: "pending", followUps: [] },
    { agentId: "c-remote", host: "studio", labels: [], state: "skipped", reason: "remote host: direct delivery reaches agents on this host only", followUps: [] },
  ],
  warnings: [],
};

describe("scout agents call", () => {
  test("prints one line per call with the tally, then one line per agent", () => {
    expect(formatAgentsCallLine(record, now)).toBe(
      'call-1  open, closes in 10m  matched 3 · replied 1 · silent 0 · skipped 1 · pending 1  select "team:studio"',
    );
    expect(formatAgentsCall(record, now).split("\n").slice(1)).toEqual([
      "  replied  a-builder  mini    On main, not pushed. (+1 follow-up)",
      "  pending  b          mini",
      "  skipped  c-remote   studio  remote host: direct delivery reaches agents on this host only",
    ]);
    expect(formatAgentsCallLine({ ...record, dryRun: true, state: "closed" }, now)).toContain("  dry run  ");
  });

  test("parses positionals and flags from the operation specs", async () => {
    expect((await parseOperationCliArgs(AGENTS_CALL_OPERATION, ["harness:claude", "Which branch?", "-w", "60", "--dry-run"])).input)
      .toEqual({ select: "harness:claude", body: "Which branch?", window: 60, dryRun: true });
    expect((await parseOperationCliArgs(AGENTS_CALL_OPERATION, ["--select", "*", "--body", "hi", "--limit", "5", "--via", "direct"])).input)
      .toEqual({ select: "*", body: "hi", limit: 5, via: "direct" });
    expect((await parseOperationCliArgs(AGENTS_CALL_STATUS_OPERATION, ["call-1"])).input).toEqual({ id: "call-1" });
    expect((await parseOperationCliArgs(AGENTS_CALL_REPLY_OPERATION, ["call-1", "On main.", "--as", "agent.a"])).input)
      .toEqual({ id: "call-1", text: "On main.", agentId: "agent.a" });
  });

  test("--board-connection and --board-channel become board, and the rest parses as before", async () => {
    const taken = takeBoardFlags(["has:open-pr", "Left?", "--via", "board", "--board-connection", "team", "--board-channel=scout/calls"]);
    expect(taken).toEqual({ args: ["has:open-pr", "Left?", "--via", "board"], board: { connectionId: "team", channel: "scout/calls" } });
    expect((await parseOperationCliArgs(AGENTS_CALL_OPERATION, taken.args)).input).toEqual({ select: "has:open-pr", body: "Left?", via: "board" });
    expect(takeBoardFlags(["*", "hi"])).toEqual({ args: ["*", "hi"] });
    expect(() => takeBoardFlags(["*", "hi", "--board-channel"])).toThrow("--board-channel requires a value.");
  });

  test("shows the board post, a board error and warnings under the call line", () => {
    const board = { ...record, via: "board" as const, board: { connectionId: "team", channel: "scout/calls", messageId: "msg-1", labels: {}, text: "Scout call call-1: ...\n\nWhich branch?" },
      boardError: "board said 503", warnings: ["has:open-pr: gh pr list --repo o/r failed (gh missing); its agents get no pr labels."] };
    expect(formatAgentsCall(board, now).split("\n").slice(1, 4)).toEqual([
      "  board team scout/calls, message msg-1",
      "  board error: board said 503",
      "  warning: has:open-pr: gh pr list --repo o/r failed (gh missing); its agents get no pr labels.",
    ]);
    const dry = { ...board, dryRun: true, boardError: undefined, warnings: [], board: { ...board.board, messageId: undefined } };
    expect(formatAgentsCall(dry, now).split("\n")[1]).toBe("  board team scout/calls (would post: Scout call call-1: ...)");
  });
});
