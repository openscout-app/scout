import { describe, expect, test } from "bun:test";
import { describeComputerLeaseEnding, readComputerLease } from "./lease-state.ts";

const ENDED = "2026-12-30T10:00:00Z";
/** Words that would send an agent back to ask, approve or retry. */
const ASKS_AGAIN = /begin a new|begin another lease|try again|retry|click allow|approve|drive_wait|drive wait/i;

describe("reading a lease", () => {
  // The rows the host writes, by who or what ended the lease.
  for (const [status, consent, endReason, code] of [
    ["cancelled", "active", "operator_stop", "lease_stopped"],
    ["cancelled", "refused", "operator_stop", "lease_stopped"],
    ["cancelled", "refused", "consent_refused", "lease_refused"],
    ["expired", "expired", "consent_expired", "lease_ended"],
    ["done", "active", "released", "lease_ended"],
    ["cancelled", "active", "allowance_removed", "lease_ended"],
  ] as const) {
    test(`${status}/${consent}/${endReason} is over, and nothing suggests asking again`, () => {
      const reading = readComputerLease({ leaseId: "l", status, consent, endReason, releasedAt: ENDED });
      expect(reading).toMatchObject({ state: "ended", code, ending: { status, consent, endReason, releasedAt: ENDED } });
      if (reading.state !== "ended") throw new Error("unreachable");
      expect(`${reading.detail} ${reading.next}`).not.toMatch(ASKS_AGAIN);
    });
  }

  test("any one sign of an ending wins over active consent and a driving status", () => {
    for (const sign of [{ releasedAt: ENDED }, { endReason: "idle" }, { outcome: "failed" }, { status: "expired" }, { consent: "withdrawn" }]) {
      expect(readComputerLease({ status: "driving", consent: "active", ...sign }).state).toBe("ended");
    }
  });

  test("only a live driving lease is usable, and only a pending one can be waited on", () => {
    expect(readComputerLease({ status: "driving", consent: "active" })).toEqual({ state: "live" });
    // A lease begun without targets has no consent field.
    expect(readComputerLease({ status: "driving" })).toEqual({ state: "live" });
    expect(readComputerLease({ status: "pending", consent: "pending" })).toEqual({ state: "pending" });
    expect(readComputerLease({ status: "driving", consent: "pending" })).toEqual({ state: "pending" });
    for (const row of [{ consent: "active" }, { status: "suspended", consent: "active" }, {}, null]) {
      expect(readComputerLease(row).state).toBe("unclear");
    }
  });

  test("without a reason, the host's other words are used, and an unknown reason is passed on", () => {
    expect(describeComputerLeaseEnding({ status: "cancelled", consent: "refused" }).code).toBe("lease_refused");
    expect(describeComputerLeaseEnding({ status: "stopped" }).code).toBe("lease_stopped");
    const silent = describeComputerLeaseEnding({ status: "cancelled", consent: "active" });
    expect(silent.detail).toContain("gave no reason");
    expect(silent.next).not.toMatch(ASKS_AGAIN);
    expect(describeComputerLeaseEnding({ endReason: "display_lost" }).detail).toContain("display lost");
    // Where nobody said no, starting over is the way on.
    expect(describeComputerLeaseEnding({ endReason: "idle" }).next).toContain("Begin a new lease");
  });
});
