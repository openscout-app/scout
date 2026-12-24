import { meshBridgeConfigPath } from "@openscout/runtime";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  meshBridgeHostAuthPath,
  meshBridgeRefusalPath,
  renderMeshBridgeStatus,
  resolveMeshBridgeHostAuth,
  type MeshBridgeStatusReport,
} from "./mesh-bridge.ts";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scout-host-auth-"));
  mkdirSync(join(directory, "runtime"), { recursive: true });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function link(expiresAt: string | null, linkedAt = iso(-DAY)) {
  writeFileSync(meshBridgeHostAuthPath(directory), JSON.stringify({ credentialId: "cred-1", expiresAt, linkedAt }));
}

function report(hostAuth: MeshBridgeStatusReport["hostAuth"]): MeshBridgeStatusReport {
  return { state: "running", pid: 4242, reason: null, generation: null, entrypoint: null, logs: null, hostAuth };
}

test("status shows an active credential with its expiry, in text and JSON", () => {
  link(iso(80 * DAY));
  const hostAuth = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW });
  expect(hostAuth).toEqual({ state: "active", expiresAt: iso(80 * DAY), nextAction: null });

  const lines = renderMeshBridgeStatus(report(hostAuth), NOW);
  expect(lines).toContain(`  host auth: active — expires ${iso(80 * DAY)} (80 days left)`);
  expect(lines.some((line) => line.includes("warning"))).toBe(false);

  const json = JSON.parse(JSON.stringify(report(hostAuth))) as MeshBridgeStatusReport;
  expect(json.hostAuth).toEqual({ state: "active", expiresAt: iso(80 * DAY), nextAction: null });
});

test("status warns through the 14-day expiring window", () => {
  link(iso(9 * DAY));
  const hostAuth = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW });
  expect(hostAuth?.state).toBe("expiring");

  const lines = renderMeshBridgeStatus(report(hostAuth), NOW);
  expect(lines).toContain(`  host auth: expiring — expires ${iso(9 * DAY)} (9 days left)`);
  const warning = lines.find((line) => line.startsWith("  warning:"));
  expect(warning).toContain("scout mesh bridge connect");

  link(iso(15 * DAY));
  expect(resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW })?.state).toBe("active");
});

test("a legacy credential with no expiresAt reads as active with no warning", () => {
  // Linked before expiries existed: a credential in the config, no host-auth file.
  const legacy = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW });
  expect(legacy).toEqual({ state: "active", expiresAt: null, nextAction: null });
  const lines = renderMeshBridgeStatus(report(legacy), NOW);
  expect(lines).toContain("  host auth: active — no expiry recorded");
  expect(lines.some((line) => line.includes("warning") || line.includes("next:"))).toBe(false);

  // Re-linked against a gateway that returns no expiry.
  link(null);
  expect(resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW }))
    .toEqual({ state: "active", expiresAt: null, nextAction: null });
});

test("no credential at all has no host auth readout", () => {
  expect(resolveMeshBridgeHostAuth({ directory, hasCredential: false, bridgeConnected: false, now: NOW })).toBeNull();
  expect(renderMeshBridgeStatus({ ...report(null), state: "not configured", pid: null }, NOW)).toEqual(["mesh bridge: not configured"]);
});

test("a recorded 4006 reads as expired and a 4003 as revoked, each with its own step", () => {
  link(iso(30 * DAY));
  const relayStep = "This host credential expired. Run `scout mesh bridge connect` on the host to sign in again; nothing else needs to change.";
  writeFileSync(meshBridgeRefusalPath(directory), JSON.stringify({ status: "credential_expired", code: 4006, nextAction: relayStep, at: NOW }));
  const expired = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: false, now: NOW });
  expect(expired).toEqual({ state: "expired", expiresAt: iso(30 * DAY), nextAction: relayStep });
  expect(renderMeshBridgeStatus(report(expired), NOW)).toContain(`  next: ${relayStep}`);

  writeFileSync(meshBridgeRefusalPath(directory), JSON.stringify({ status: "credential_revoked", code: 4003, nextAction: null, at: NOW }));
  const revoked = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: false, now: NOW });
  expect(revoked?.state).toBe("revoked");
  const lines = renderMeshBridgeStatus(report(revoked), NOW);
  expect(lines).toContain("  host auth: revoked");
  expect(lines.find((line) => line.startsWith("  next:"))).toContain("Re-link");
});

test("a foreground refusal does not override a live supervised bridge", () => {
  link(iso(80 * DAY));
  writeFileSync(`${meshBridgeConfigPath(directory)}.host-auth`, JSON.stringify({ status: "credential_revoked", code: 4003, at: NOW }));
  const input = { directory, hasCredential: true, now: NOW };
  expect(resolveMeshBridgeHostAuth({ ...input, bridgeConnected: true })?.state).toBe("active");
  expect(resolveMeshBridgeHostAuth({ ...input, bridgeConnected: false })?.state).toBe("revoked");
});

test("a refusal from before the current link is ignored", () => {
  link(iso(80 * DAY), iso(0));
  writeFileSync(meshBridgeRefusalPath(directory), JSON.stringify({ status: "credential_expired", code: 4006, nextAction: null, at: NOW - DAY }));
  expect(resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: true, now: NOW })?.state).toBe("active");
});

test("an unconnected bridge with a healthy credential reads as offline", () => {
  link(iso(80 * DAY));
  const offline = resolveMeshBridgeHostAuth({ directory, hasCredential: true, bridgeConnected: false, now: NOW });
  expect(offline?.state).toBe("offline");
  expect(offline?.expiresAt).toBe(iso(80 * DAY));
});
