import { describe, expect, test } from "bun:test";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";
import { SessionControlConflictError, SessionControlLedger } from "./session-control-ledger.js";

function makeLedger(now: () => number = () => 1_000) {
  const db = openControlPlaneSqliteDatabase(":memory:") as ControlPlaneSqliteTransactionalDatabase;
  return new SessionControlLedger(db, { now });
}

const opAttr = { actorId: "operator", rootActorId: "operator", source: "local-admin" as const };

describe("SessionControlLedger", () => {
  test("enforces single-claim mutual exclusion across racing rungs and only retries refused_nothing_sent", () => {
    let clock = 10_000;
    const ledger = makeLedger(() => clock);
    const { inserted, record } = ledger.enqueueOrGet({
      requestId: "req-race-1",
      sessionId: "sess-astra",
      intent: "steer",
      prompt: "Check iPad viewport",
      authorityTier: "local_operator",
      attribution: opAttr,
    });
    expect(inserted).toBe(true);
    expect(record.status).toBe("queued");

    // Duplicate enqueue with identical params replays; changed prompt conflicts with 409.
    expect(ledger.enqueueOrGet({
      requestId: "req-race-1",
      sessionId: "sess-astra",
      intent: "steer",
      prompt: "Check iPad viewport",
      authorityTier: "local_operator",
      attribution: opAttr,
    }).inserted).toBe(false);
    expect(() => ledger.enqueueOrGet({
      requestId: "req-race-1",
      sessionId: "sess-astra",
      intent: "steer",
      prompt: "Different prompt",
      authorityTier: "local_operator",
      attribution: opAttr,
    })).toThrow(SessionControlConflictError);

    // Rung 1 claims; competing Rung 2 (hook/web/GUI) cannot claim while lease is active.
    const claim1 = ledger.claimForRung(record.id, { rung: "codex_daemon", leaseId: "l-1", leaseMs: 10_000 });
    expect(claim1?.record.status).toBe("claimed");
    expect(ledger.claimForRung(record.id, { rung: "hook_post_tool", leaseId: "l-2" })).toBeNull();
    expect(ledger.claimNextPendingForSession("sess-astra", { rung: "leased_gui", intents: ["steer"] })).toBeNull();

    // Rung 1 proves nothing was sent -> Rung 2 may now claim.
    const refused = ledger.settle(record.id, "l-1", {
      status: "refused_nothing_sent",
      detail: "not loaded in daemon",
    });
    expect(refused?.status).toBe("refused_nothing_sent");

    const claim2 = ledger.claimForRung(record.id, { rung: "leased_gui", leaseId: "l-2" });
    expect(claim2?.record.rung).toBe("leased_gui");

    // Once submitted is checkpointed before irreversible write, refused_nothing_sent is upgraded to uncertain and no rung can claim again.
    expect(ledger.markSubmitted(record.id, "l-2", { method: "composer.send", transport: "scout-computer" })).toBe(true);
    const settled = ledger.settle(record.id, "l-2", { status: "refused_nothing_sent", detail: "rpc timeout" });
    expect(settled?.status).toBe("uncertain");
    expect(ledger.claimForRung(record.id, { rung: "tmux_fallback", leaseId: "l-3" })).toBeNull();
  });

  test("reconcileAfterRestart marks submitted as uncertain and returns pre-write claims to queued", () => {
    const ledger = makeLedger(() => 5_000);
    const beforeWrite = ledger.enqueueOrGet({
      requestId: "req-before",
      sessionId: "sess-1",
      intent: "queue",
      prompt: "after turn",
      authorityTier: "local_operator",
      attribution: opAttr,
    }).record;
    const afterWrite = ledger.enqueueOrGet({
      requestId: "req-after",
      sessionId: "sess-1",
      intent: "steer",
      prompt: "mid turn",
      authorityTier: "local_operator",
      attribution: opAttr,
    }).record;

    ledger.claimForRung(beforeWrite.id, { rung: "codex_daemon", leaseId: "l-a" });
    ledger.claimForRung(afterWrite.id, { rung: "leased_gui", leaseId: "l-b" });
    ledger.markSubmitted(afterWrite.id, "l-b", { method: "composer.send", transport: "scout-computer" });

    const summary = ledger.reconcileAfterRestart();
    expect(summary).toEqual({ markedUncertain: 1, releasedClaims: 1 });
    expect(ledger.get(beforeWrite.id)?.status).toBe("queued");
    expect(ledger.get(afterWrite.id)?.status).toBe("uncertain");
  });

  test("urgent items claim ahead of regular queued items", () => {
    let clock = 1_000;
    const ledger = makeLedger(() => ++clock);
    const normal = ledger.enqueueOrGet({
      requestId: "req-normal",
      sessionId: "sess-1",
      intent: "queue",
      prompt: "normal",
      authorityTier: "local_operator",
      attribution: opAttr,
    }).record;
    const urgent = ledger.enqueueOrGet({
      requestId: "req-urgent",
      sessionId: "sess-1",
      intent: "queue",
      urgent: true,
      prompt: "urgent fix",
      authorityTier: "local_operator",
      attribution: opAttr,
    }).record;

    const first = ledger.claimNextPendingForSession("sess-1", { rung: "hook_post_tool", intents: ["queue", "steer"] });
    expect(first?.record.id).toBe(urgent.id);
    const second = ledger.claimNextPendingForSession("sess-1", { rung: "hook_post_tool", intents: ["queue", "steer"] });
    expect(second?.record.id).toBe(normal.id);
  });

  test("persists allowUiFallback and allows provedNothingSent downgrade after submission checkpoint", () => {
    const ledger = makeLedger(() => 2_000);
    const { record } = ledger.enqueueOrGet({
      requestId: "req-mesh-1",
      sessionId: "sess-desktop",
      intent: "queue",
      allowUiFallback: false,
      prompt: "protocol only",
      authorityTier: "guest",
      attribution: opAttr,
    });
    expect(record.allowUiFallback).toBe(false);
    expect(ledger.get(record.id)?.allowUiFallback).toBe(false);

    const claim = ledger.claimForRung(record.id, { rung: "managed_protocol", leaseId: "l-proto" });
    expect(claim).not.toBeNull();
    expect(ledger.markSubmitted(record.id, "l-proto")).toBe(true);
    const settled = ledger.settle(record.id, "l-proto", {
      status: "refused_nothing_sent",
      provedNothingSent: true,
      detail: "turn_changed",
    });
    expect(settled?.status).toBe("refused_nothing_sent");
  });
});
