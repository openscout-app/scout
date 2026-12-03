import { describe, expect, test } from "bun:test";

import {
  currentProcessClaim,
  formatProcessClaimLine,
  isProcessClaimOwnedBy,
} from "./process-identity.js";

describe("qualified process claims", () => {
  test("matches the current process claim with its instance token", () => {
    const claim = currentProcessClaim();
    const line = formatProcessClaimLine(1_700_000_000_000, claim);
    expect(isProcessClaimOwnedBy(line, claim)).toBe(true);
  });

  test("rejects a recycled PID carrying a different instance token", () => {
    const line = formatProcessClaimLine(1_700_000_000_000, { pid: process.pid, token: "deadbeef00001111" });
    expect(isProcessClaimOwnedBy(line, { pid: process.pid, token: "cafebabe22223333" })).toBe(false);
  });

  test("rejects a different PID even with the same token", () => {
    const line = formatProcessClaimLine(1_700_000_000_000, { pid: process.pid + 1, token: "same-token" });
    expect(isProcessClaimOwnedBy(line, { pid: process.pid, token: "same-token" })).toBe(false);
  });

  test("remains backwards-compatible with legacy two-field lock lines", () => {
    expect(isProcessClaimOwnedBy(`${process.pid} 1700000000000\n`)).toBe(true);
    expect(isProcessClaimOwnedBy(`${process.pid + 1} 1700000000000\n`)).toBe(false);
    expect(isProcessClaimOwnedBy("not-a-pid 123\n")).toBe(false);
    expect(isProcessClaimOwnedBy(`${process.pid}\n`)).toBe(false);
  });
});
