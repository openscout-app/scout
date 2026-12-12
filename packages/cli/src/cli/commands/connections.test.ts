import { describe, expect, test } from "bun:test";
import type { ConnectionsSnapshot } from "@openscout/protocol";

import { createScoutOutput } from "../output.ts";
import { parseConnectionsArgs, renderConnectionsSnapshot, runConnectionsCommand } from "./connections.ts";

function captureOutput(mode: "plain" | "json" = "plain") {
  let out = "";
  const output = createScoutOutput(mode, (chunk) => { out += `${chunk}\n`; });
  return { output, text: () => out };
}

const SAMPLE_SNAPSHOT: ConnectionsSnapshot = {
  protocol: "scout-connections/1",
  projectedAt: 1_700_000_000_000,
  thisMachine: {
    nodeId: "macbook-pro",
    label: "MacBook Pro",
    keyId: "a".repeat(64),
    fingerprint: "osc1:abcd-efgh",
    operatorScope: "local",
    transportMode: "guest",
    guestTransportActive: true,
    transportReady: true,
    endpoints: ["https://100.64.0.20:43110"],
    tlsSpkiFingerprint: "b".repeat(64),
    mdnsAdvertising: false,
    gateMode: "enforce",
  },
  machines: [
    { id: "macbook-pro", label: "MacBook Pro", local: true, status: "online", brokerUrl: "http://127.0.0.1:43110", keyId: "a".repeat(64), tier: "local", lastSeenAt: 1_700_000_000_000 },
  ],
  assistants: [
    {
      id: "grant-1",
      requestId: "req-1",
      label: "Muse",
      actorId: "guest.muse",
      keyId: "c".repeat(64),
      mode: "direct",
      status: "active",
      readiness: "connected",
      allowedTargets: ["scoutbot"],
      postQuantum: true,
      ownerHandle: "arach",
      createdAt: 1_699_900_000_000,
      expiresAt: 1_702_500_000_000,
      lastUsedAt: 1_699_999_000_000,
      revokedAt: null,
    },
  ],
  access: {
    activeAssistantCount: 1,
    requiresReapprovalCount: 0,
    waitingForTransportCount: 0,
    readyAssistantCount: 0,
    connectedAssistantCount: 1,
    expiredAssistantCount: 0,
    revokedAssistantCount: 0,
    pendingProposalCount: 0,
    pendingProposals: [],
  },
  advancedNetworking: {
    directNetworkingOptedIn: false,
    mdnsAdvertising: false,
    trustedPeerCount: 0,
    pendingEnrollmentCount: 0,
  },
};

describe("scout connections CLI", () => {
  test("parses status and revoke flags cleanly", () => {
    expect(parseConnectionsArgs([])).toEqual({ kind: "status" });
    expect(parseConnectionsArgs(["status", "--json"])).toEqual({ kind: "status" });
    expect(parseConnectionsArgs(["revoke", "grant-1", "--dry-run"])).toEqual({
      kind: "revoke", grantId: "grant-1", requestId: undefined, dryRun: true, propose: false, rationale: undefined,
    });
    expect(parseConnectionsArgs(["revoke", "--request-id", "req-1", "--propose", "--rationale", "Rotate key"])).toEqual({
      kind: "revoke", grantId: undefined, requestId: "req-1", dryRun: false, propose: true, rationale: "Rotate key",
    });
    expect(() => parseConnectionsArgs(["revoke"])).toThrow();
    expect(() => parseConnectionsArgs(["revoke", "grant-1", "--request-id", "req-1"])).toThrow();
  });

  test("renders all five sections in human-readable text", () => {
    const rendered = renderConnectionsSnapshot(SAMPLE_SNAPSHOT);
    expect(rendered).toContain("This machine: MacBook Pro (macbook-pro)");
    expect(rendered).toContain("guest Tailscale TLS ready");
    expect(rendered).toContain("My machines (1):");
    expect(rendered).toContain("Connected assistants & access (1 active):");
    expect(rendered).toContain("Muse [grant-1] · connected");
    expect(rendered).toContain("Advanced networking (optional): hosted-first");
  });

  test("routes status, --dry-run, --propose, and direct revoke to the expected broker endpoints", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = async (url: URL, init: RequestInit) => {
      calls.push({
        method: init.method ?? "GET",
        path: url.pathname,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.pathname === "/v1/connections") return Response.json(SAMPLE_SNAPSHOT);
      if (url.pathname === "/v1/hub/proposals") {
        return Response.json({ id: "prop-1", state: "pending", preview: { before: { id: "grant-1", label: "Muse" } } });
      }
      return Response.json({ ok: true, grant: { id: "grant-1", label: "Muse" } });
    };

    const statusOut = captureOutput("json");
    await runConnectionsCommand({ output: statusOut.output }, ["--json"], { brokerUrl: "http://127.0.0.1:43110", fetchImpl });
    expect(JSON.parse(statusOut.text()).protocol).toBe("scout-connections/1");

    const dryOut = captureOutput("plain");
    await runConnectionsCommand({ output: dryOut.output }, ["revoke", "grant-1", "--dry-run"], { brokerUrl: "http://127.0.0.1:43110", fetchImpl });
    expect(dryOut.text()).toContain("Dry-run preview: would revoke Muse");

    const proposeOut = captureOutput("plain");
    await runConnectionsCommand({ output: proposeOut.output }, ["revoke", "--request-id", "req-1", "--propose"], { brokerUrl: "http://127.0.0.1:43110", fetchImpl });
    expect(proposeOut.text()).toContain("Queued operator proposal prop-1");

    const revokeOut = captureOutput("plain");
    await runConnectionsCommand({ output: revokeOut.output }, ["revoke", "grant-1"], { brokerUrl: "http://127.0.0.1:43110", fetchImpl });
    expect(revokeOut.text()).toContain("Revoked Muse (grant-1).");

    expect(calls).toEqual([
      { method: "GET", path: "/v1/connections", body: undefined },
      { method: "POST", path: "/v1/hub/proposals", body: { change: { kind: "guest-revoke", grantId: "grant-1" }, rationale: "Preview guest grant revocation", dryRun: true } },
      { method: "POST", path: "/v1/hub/proposals", body: { change: { kind: "guest-revoke", requestId: "req-1" }, rationale: "Revoke guest grant" } },
      { method: "POST", path: "/v1/guest-grants/revoke", body: { grantId: "grant-1" } },
    ]);
  });
});
