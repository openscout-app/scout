import { describe, expect, test } from "bun:test";
import {
  BRIDGE_CLOSE_CREDENTIAL_EXPIRED,
  BRIDGE_CLOSE_CREDENTIAL_REVOKED,
  BRIDGE_CLOSE_REPLACED,
  classifyTerminalBridgeClose,
} from "./mesh-bridge.ts";

describe("classifyTerminalBridgeClose (G2)", () => {
  test("treats 4001 replaced as terminal with unique-node guidance", () => {
    const info = classifyTerminalBridgeClose(BRIDGE_CLOSE_REPLACED, "Replaced by new bridge");
    expect(info?.status).toBe("replaced");
    expect(info?.message).toContain("--node");
  });

  test("treats 4003 revoked and HTTP 401 handshake errors as terminal", () => {
    const revoked = classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_REVOKED, "Credential revoked");
    expect(revoked?.status).toBe("credential_revoked");
    expect(revoked?.message).toContain("scout mesh bridge connect");

    const http401 = classifyTerminalBridgeClose(1006, "", "Unexpected server response: 401");
    expect(http401?.status).toBe("credential_revoked");
  });

  test("treats 4006 expired as terminal and distinct from 4003, with the renewal step", () => {
    const expired = classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_EXPIRED, "Credential expired");
    expect(expired?.status).toBe("credential_expired");
    expect(expired?.message).toContain("Renew it with `scout mesh bridge connect`");
    expect(classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_REVOKED, "Credential revoked")?.message).toContain("Re-link");
  });

  test("keeps transient disconnects (1006, 4002) reconnectable", () => {
    expect(classifyTerminalBridgeClose(1006, "")).toBeNull();
    expect(classifyTerminalBridgeClose(4002, "bridge reconnect")).toBeNull();
  });
});
