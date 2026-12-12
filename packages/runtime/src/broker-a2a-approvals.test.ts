import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { A2AApprovalMismatchError, createBrokerA2AApprovalStore } from "./broker-a2a-approvals.js";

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

      // Payload mismatch on same edgeTaskId fails closed (prevents approval replay).
      expect(() =>
        reloaded.enqueueOrGet({
          edgeTaskId: "task-1",
          workloadId: "wl_1111111111111111",
          agentId: "builder",
          callerPrincipalId: "wag:https://issuer.example/peer-1",
          issuer: "https://issuer.example",
          subject: "peer-1",
          scope: "team",
          teamId: "core",
          text: "DIFFERENT PAYLOAD",
          expiresAt: new Date(nowMs + 60_000).toISOString(),
        }),
      ).toThrow(A2AApprovalMismatchError);

      // Single-use claimForDispatch succeeds once and blocks replay.
      const third = reloaded.enqueueOrGet({
        edgeTaskId: "task-3",
        workloadId: "wl_1111111111111111",
        agentId: "builder",
        callerPrincipalId: "wag:https://issuer.example/peer-3",
        issuer: "https://issuer.example",
        subject: "peer-3",
        scope: "owner",
        text: "Run once",
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      expect(reloaded.claimForDispatch(third.approvalId)).toBeNull(); // still pending
      reloaded.decide(third.approvalId, "approve", { decidedBy: "operator" });
      expect(reloaded.claimForDispatch(third.approvalId)?.approvalId).toBe(third.approvalId);
      expect(reloaded.claimForDispatch(third.approvalId)).toBeNull(); // already consumed

      // Fail closed if persisting claimForDispatch fails (prevents replay after restart).
      const fourth = reloaded.enqueueOrGet({
        edgeTaskId: "task-4",
        workloadId: "wl_1111111111111111",
        agentId: "builder",
        callerPrincipalId: "wag:https://issuer.example/peer-4",
        issuer: "https://issuer.example",
        subject: "peer-4",
        scope: "owner",
        text: "Durable claim required",
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      reloaded.decide(fourth.approvalId, "approve", { decidedBy: "operator" });
      chmodSync(dir, 0o500);
      try {
        expect(reloaded.claimForDispatch(fourth.approvalId)).toBeNull();
      } finally {
        chmodSync(dir, 0o700);
      }
      // Once writable again, claim succeeds cleanly once and persists.
      expect(reloaded.claimForDispatch(fourth.approvalId)?.approvalId).toBe(fourth.approvalId);
      expect(reloaded.claimForDispatch(fourth.approvalId)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
