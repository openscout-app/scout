import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import {
  BRIDGE_CLOSE_CREDENTIAL_EXPIRED,
  BRIDGE_CLOSE_CREDENTIAL_REVOKED,
  HOST_AUTH_EXPIRING_MS,
  classifyTerminalBridgeClose,
  deriveHostAuth,
  hostAuthRefusalRecord,
  parseBridgeAuthFailure,
  readBridgeAuthFailure,
  readNamedBridgeAuthFailure,
  readHostAuth,
  readHostAuthRefusalRecord,
  refineHandshakeAuthClose,
  terminalBridgeCloseFromAuthFailure,
} from "./host-auth.ts";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const EXPIRED_ACTION = "This host credential expired. Run `scout mesh bridge connect` on the host to sign in again; nothing else needs to change.";
const REVOKED_ACTION = "This host credential was revoked. Do not retry with it. Run `scout mesh bridge connect` on the host with the same sign-in provider to link the host again.";

describe("bridge close codes", () => {
  test("4006 is terminal as credential_expired and names the renewal step", () => {
    const expired = classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_EXPIRED, "Credential expired");
    expect(BRIDGE_CLOSE_CREDENTIAL_EXPIRED).toBe(4006);
    expect(expired?.status).toBe("credential_expired");
    expect(expired?.message).toContain("(4006)");
    expect(expired?.message).toContain("Renew it with `scout mesh bridge connect`");
    expect(expired?.message).toContain("stopping reconnect");
  });

  test("4003 stays credential_revoked with the re-link message", () => {
    const revoked = classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_REVOKED, "Credential revoked");
    expect(BRIDGE_CLOSE_CREDENTIAL_REVOKED).toBe(4003);
    expect(revoked?.status).toBe("credential_revoked");
    expect(revoked?.message).toBe("bridge: credential_revoked (4003); stopping reconnect. Re-link this host with `scout mesh bridge connect`.");
  });

  test("a 401 on the upgrade is terminal; transient closes are not", () => {
    expect(classifyTerminalBridgeClose(1006, "", "Unexpected server response: 401")?.status).toBe("credential_revoked");
    expect(classifyTerminalBridgeClose(1006, "", "401 token_expired")?.status).toBe("credential_expired");
    expect(classifyTerminalBridgeClose(1006, "")).toBeNull();
    expect(classifyTerminalBridgeClose(4002, "bridge reconnect")).toBeNull();
  });
});

describe("401 bodies", () => {
  test("token_expired and token_revoked are distinct and carry nextAction verbatim", async () => {
    const expired = await readBridgeAuthFailure(Response.json({ error: "token_expired", nextAction: EXPIRED_ACTION }, { status: 401 }));
    const revoked = await readBridgeAuthFailure(Response.json({ error: "token_revoked", nextAction: REVOKED_ACTION }, { status: 401 }));
    expect(expired).toEqual({ status: "credential_expired", error: "token_expired", nextAction: EXPIRED_ACTION });
    expect(revoked).toEqual({ status: "credential_revoked", error: "token_revoked", nextAction: REVOKED_ACTION });
    expect(terminalBridgeCloseFromAuthFailure(required(expired)).message)
      .toBe(`bridge: credential_expired (HTTP 401); stopping reconnect. ${EXPIRED_ACTION}`);
    expect(terminalBridgeCloseFromAuthFailure(required(revoked)).message)
      .toBe(`bridge: credential_revoked (HTTP 401); stopping reconnect. ${REVOKED_ACTION}`);
  });

  test("the 401 body limit counts UTF-8 bytes, not code units", async () => {
    const response = Response.json({ error: "token_expired", nextAction: "界".repeat(6000) }, { status: 401 });
    expect(await readBridgeAuthFailure(response)).toEqual({ status: "credential_revoked", error: null, nextAction: null });
  });

  test("a body that is not JSON falls back to the re-link message", async () => {
    const failure = await readBridgeAuthFailure(new Response("<html>Unauthorized</html>", { status: 401 }));
    expect(failure).toEqual({ status: "credential_revoked", error: null, nextAction: null });
    expect(terminalBridgeCloseFromAuthFailure(required(failure)).message)
      .toBe("bridge: credential_revoked (HTTP 401); stopping reconnect. Re-link this host with `scout mesh bridge connect`.");
    expect(parseBridgeAuthFailure(null).status).toBe("credential_revoked");
    expect(parseBridgeAuthFailure("[1]").nextAction).toBeNull();
  });

  test("a health check ends a live bridge only on a named refusal", async () => {
    expect(await readNamedBridgeAuthFailure(Response.json({ error: "unauthorized" }, { status: 401 }))).toBeNull();
    expect(await readNamedBridgeAuthFailure(new Response("<html>Unauthorized</html>", { status: 401 }))).toBeNull();
    expect((await readNamedBridgeAuthFailure(Response.json({ error: "token_expired" }, { status: 401 })))?.status).toBe("credential_expired");
    expect((await readNamedBridgeAuthFailure(Response.json({ error: "token_revoked" }, { status: 401 })))?.status).toBe("credential_revoked");
  });

  test("other statuses are not auth failures, and control characters never reach the terminal", async () => {
    expect(await readBridgeAuthFailure(Response.json({ bridgeConnected: true }))).toBeNull();
    expect(await readBridgeAuthFailure(new Response("busy", { status: 503 }))).toBeNull();
    expect(parseBridgeAuthFailure(JSON.stringify({ error: "token_expired", nextAction: "run\u001b[31m this" })).nextAction).toBe("run [31m this");
  });

  test("a refused upgrade is refined from the relay's 401 body, and survives a failed probe", async () => {
    const guessed = required(classifyTerminalBridgeClose(1006, "", "Unexpected server response: 401"));
    const refined = await refineHandshakeAuthClose(guessed, async () =>
      Response.json({ error: "token_expired", nextAction: EXPIRED_ACTION }, { status: 401 }));
    expect(refined.status).toBe("credential_expired");
    expect(refined.nextAction).toBe(EXPIRED_ACTION);
    expect(refined.message).toContain(EXPIRED_ACTION);

    // The upgrade route may not answer; the next probe still can.
    const second = await refineHandshakeAuthClose(guessed,
      async () => { throw new Error("offline"); },
      async () => Response.json({ error: "token_revoked", nextAction: REVOKED_ACTION }, { status: 401 }));
    expect(second.status).toBe("credential_revoked");
    expect(second.nextAction).toBe(REVOKED_ACTION);

    const healthy = Response.json({ bridgeConnected: false });
    expect(await readBridgeAuthFailure(healthy)).toBeNull();
    expect(await healthy.json()).toEqual({ bridgeConnected: false });

    expect(await refineHandshakeAuthClose(guessed, async () => { throw new Error("offline"); })).toBe(guessed);
    expect(await refineHandshakeAuthClose(guessed, async () => Response.json({ bridgeConnected: false }))).toBe(guessed);

    // A close code is already exact: no probe.
    const byCode = required(classifyTerminalBridgeClose(BRIDGE_CLOSE_CREDENTIAL_REVOKED, "Credential revoked"));
    expect(await refineHandshakeAuthClose(byCode, async () => { throw new Error("must not be called"); })).toBe(byCode);
  });
});

describe("hostAuth", () => {
  test("active, expiring inside 14 days, and expired", () => {
    expect(deriveHostAuth({ expiresAt: iso(60 * DAY), now: NOW })).toEqual({ state: "active", expiresAt: iso(60 * DAY), nextAction: null });
    expect(deriveHostAuth({ expiresAt: iso(HOST_AUTH_EXPIRING_MS + 1000), now: NOW }).state).toBe("active");
    const expiring = deriveHostAuth({ expiresAt: iso(HOST_AUTH_EXPIRING_MS), now: NOW });
    expect(expiring.state).toBe("expiring");
    expect(expiring.nextAction).toContain("scout mesh bridge connect");
    expect(deriveHostAuth({ expiresAt: iso(DAY), now: NOW }).state).toBe("expiring");
    expect(deriveHostAuth({ expiresAt: iso(0), now: NOW }).state).toBe("expired");
    expect(deriveHostAuth({ expiresAt: iso(-DAY), now: NOW }).state).toBe("expired");
  });

  test("a legacy credential with no expiresAt is active and never warns", () => {
    expect(deriveHostAuth({ now: NOW })).toEqual({ state: "active", expiresAt: null, nextAction: null });
    expect(deriveHostAuth({ expiresAt: null, bridgeConnected: true, now: NOW }).state).toBe("active");
    expect(deriveHostAuth({ expiresAt: "not a date", now: NOW }).expiresAt).toBeNull();
  });

  test("a relay refusal outranks the stored expiry; offline only when nothing else is wrong", () => {
    const expired = deriveHostAuth({ expiresAt: iso(30 * DAY), refusal: { status: "credential_expired", nextAction: EXPIRED_ACTION }, now: NOW });
    expect(expired).toEqual({ state: "expired", expiresAt: iso(30 * DAY), nextAction: EXPIRED_ACTION });
    const revoked = deriveHostAuth({ expiresAt: iso(30 * DAY), refusal: { status: "credential_revoked" }, now: NOW });
    expect(revoked.state).toBe("revoked");
    expect(revoked.expiresAt).toBeNull();
    expect(revoked.nextAction).toContain("Re-link");
    expect(deriveHostAuth({ expiresAt: iso(30 * DAY), bridgeConnected: false, now: NOW }).state).toBe("offline");
    expect(deriveHostAuth({ expiresAt: iso(DAY), bridgeConnected: false, now: NOW }).state).toBe("expiring");
  });

  test("reads a relay readout and rejects malformed ones", () => {
    expect(readHostAuth({ state: "expiring", expiresAt: iso(DAY), nextAction: "renew" }))
      .toEqual({ state: "expiring", expiresAt: iso(DAY), nextAction: "renew" });
    expect(readHostAuth({ state: "offline", expiresAt: null, nextAction: null }))
      .toEqual({ state: "offline", expiresAt: null, nextAction: null });
    expect(readHostAuth({ state: "sleeping" })).toBeNull();
    expect(readHostAuth(null)).toBeNull();
  });

  test("the refusal record round-trips and skips a replaced connection", () => {
    const record = hostAuthRefusalRecord(required(classifyTerminalBridgeClose(4006, "Credential expired")), NOW);
    expect(record).toEqual({ status: "credential_expired", code: 4006, nextAction: null, at: NOW });
    expect(readHostAuthRefusalRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(hostAuthRefusalRecord(required(classifyTerminalBridgeClose(4001, "Replaced")), NOW)).toBeNull();
    expect(readHostAuthRefusalRecord({ status: "replaced", at: NOW })).toBeNull();
  });
});
