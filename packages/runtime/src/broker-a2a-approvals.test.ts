import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBrokerA2AApprovalStore } from "./broker-a2a-approvals.js";

describe("BrokerA2AApprovalStore", () => {
  test("persists pending approvals, enforces single-shot decisions, and expires stale entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-a2a-approvals-"));
    try {
      let nowMs = Date.parse("2026-12-12T10:00:00.000Z");
      const store = createBrokerA2AApprovalStore({
        supportDirectory: dir,
        now: () => nowMs,
      });

      const first = store.enqueueOrGet({
        edgeTaskId: "task-1",
        workloadId: "wl_1111111111111111",
        agentId: "builder",
        callerPrincipalId: "wag:https://issuer.example/peer-1",
        issuer: "https://issuer.example",
        subject: "peer-1",
        scope: "team",
        teamId: "core",
        text: "Run migrations",
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      expect(first.status).toBe("pending");
      expect(first.approvalId.startsWith("a2a_apr_")).toBe(true);

      // Idempotent enqueue by edgeTaskId.
      const dup = store.enqueueOrGet({
        edgeTaskId: "task-1",
        workloadId: "wl_1111111111111111",
        agentId: "builder",
        callerPrincipalId: "wag:https://issuer.example/peer-1",
        issuer: "https://issuer.example",
        subject: "peer-1",
        scope: "team",
        teamId: "core",
        text: "Run migrations",
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      expect(dup.approvalId).toBe(first.approvalId);

      // Deny is single-shot and cannot later flip to approved.
      const denied = store.decide(first.approvalId, "deny", {
        decidedBy: "operator",
        note: "Not now",
      });
      expect(denied?.status).toBe("denied");
      const attemptedFlip = store.decide(first.approvalId, "approve", { decidedBy: "operator" });
      expect(attemptedFlip?.status).toBe("denied");

      // Reload from disk preserves decided record.
      const reloaded = createBrokerA2AApprovalStore({
        supportDirectory: dir,
        now: () => nowMs,
      });
      expect(reloaded.get(first.approvalId)?.status).toBe("denied");
      expect(reloaded.get(first.approvalId)?.decisionNote).toBe("Not now");

      // Expiring task cannot be approved after expiresAt.
      const second = reloaded.enqueueOrGet({
        edgeTaskId: "task-2",
        workloadId: "wl_1111111111111111",
        agentId: "builder",
        callerPrincipalId: "wag:https://issuer.example/peer-2",
        issuer: "https://issuer.example",
        subject: "peer-2",
        scope: "owner",
        text: "Check status",
        expiresAt: new Date(nowMs + 5_000).toISOString(),
      });
      nowMs += 10_000;
      const expired = reloaded.decide(second.approvalId, "approve");
      expect(expired?.status).toBe("expired");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
