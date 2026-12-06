import { describe, expect, test } from "bun:test";
import {
  AGENTS_CALL_OPERATION,
  AGENTS_CALL_REPLY_OPERATION,
  AGENTS_CALL_STATUS_OPERATION,
  type AgentsCallRecord,
} from "@openscout/runtime/operations";
import { parseOperationCliArgs } from "../operation-cli.ts";
import { formatAgentsCall, formatAgentsCallLine } from "./agents.ts";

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
});
