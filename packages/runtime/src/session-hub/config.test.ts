import { loadOrCreateNodeIdentity, nodeKeyId } from "../node-identity.js";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultConsentItems,
  resolveDefaultSessionHubHostIdentity,
  loadSessionHubConfig,
  normalizeSessionHubUrl,
  removeSessionHubConfig,
  resolveSessionHubConfigPath,
  resolveSessionHubCredential,
  saveSessionHubConfig,
  toSessionHubWsUrl,
} from "./config.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("session-hub config", () => {
  test("enrolls the canonical node key, not a store-local ID or hostname hash", () => {
    const home = makeTempDir("scout-hub-node-");
    const env = { HOME: home, OPENSCOUT_HOME: join(home, ".openscout"), OPENSCOUT_INSTANCE: "prod" };
    const state = join(env.OPENSCOUT_HOME, "state");
    expect(() => resolveDefaultSessionHubHostIdentity({ supportDirectory: state, env })).toThrow("No Scout node identity");
    const identity = loadOrCreateNodeIdentity(state, { env });
    expect(existsSync(join(env.OPENSCOUT_HOME, "identity", "node-identity.json"))).toBe(true);
    expect(resolveDefaultSessionHubHostIdentity({ supportDirectory: state, env }).hostId).toBe(nodeKeyId(identity.publicKey));
  });

  test("validates and normalizes hub URLs and WS endpoints", () => {
    expect(normalizeSessionHubUrl("https://hub.example.test/")).toBe("https://hub.example.test");
    expect(normalizeSessionHubUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(normalizeSessionHubUrl("http://localhost:8787/api/")).toBe("http://localhost:8787/api");

    expect(() => normalizeSessionHubUrl("http://hub.example.test")).toThrow();
    expect(() => normalizeSessionHubUrl("https://user:pass@hub.example.test")).toThrow();
    expect(() => normalizeSessionHubUrl("https://hub.example.test?foo=bar")).toThrow();

    expect(toSessionHubWsUrl("https://hub.example.test/", "sess/1")).toBe(
      "wss://hub.example.test/v1/hub/runner/sess%2F1",
    );
    expect(toSessionHubWsUrl("http://127.0.0.1:8787", "sess_2")).toBe(
      "ws://127.0.0.1:8787/v1/hub/runner/sess_2",
    );
  });

  test("persists, reads, and removes hub.json with 0600 permissions", () => {
    const stateDir = makeTempDir("scout-hub-cfg-");
    expect(loadSessionHubConfig({ supportDirectory: stateDir })).toBeNull();

    const saved = saveSessionHubConfig(
      {
        hubUrl: "https://hub.example.test/",
        spaceId: "space_1",
        hostId: "host_abc",
        hostLabel: "dev-machine",
        enabled: true,
        shadowRefs: true,
        consentAcceptedAt: "2026-12-01T12:00:00.000Z",
        acceptedItems: defaultConsentItems(true),
      },
      { supportDirectory: stateDir },
    );

    expect(saved.hubUrl).toBe("https://hub.example.test");
    expect(saved.acceptedItems).toContain("git-shadow-refs");

    const mode = statSync(resolveSessionHubConfigPath({ supportDirectory: stateDir })).mode & 0o777;
    expect(mode).toBe(0o600);

    const loaded = loadSessionHubConfig({ supportDirectory: stateDir });
    expect(loaded).toEqual(saved);

    expect(removeSessionHubConfig({ supportDirectory: stateDir })).toBe(true);
    expect(loadSessionHubConfig({ supportDirectory: stateDir })).toBeNull();
    expect(removeSessionHubConfig({ supportDirectory: stateDir })).toBe(false);
  });

  test("resolves credential from OPENSCOUT_HUB_TOKEN or mesh-bridge config", async () => {
    const stateDir = makeTempDir("scout-hub-cred-");

    // 1. No credential configured
    expect(
      await resolveSessionHubCredential({
        supportDirectory: stateDir,
        env: {},
      }),
    ).toBeNull();

    // 2. Mesh bridge stored token
    writeFileSync(
      join(stateDir, "mcp-bridge.json"),
      JSON.stringify({
        relayUrl: "https://relay.example.test",
        token: "osbr_bridge_stored_token",
      }),
      { mode: 0o600 },
    );
    expect(
      await resolveSessionHubCredential({
        supportDirectory: stateDir,
        env: {},
      }),
    ).toEqual({
      token: "osbr_bridge_stored_token",
      source: "mesh-bridge",
    });

    // 3. Explicit OPENSCOUT_HUB_TOKEN env overrides
    expect(
      await resolveSessionHubCredential({
        supportDirectory: stateDir,
        env: { OPENSCOUT_HUB_TOKEN: "osbr_env_token" },
      }),
    ).toEqual({
      token: "osbr_env_token",
      source: "env",
    });
  });
});
