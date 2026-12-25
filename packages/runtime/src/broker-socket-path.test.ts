import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBrokerServiceConfig } from "./broker-process-manager.js";
import { resolveBrokerListenPort, resolveBrokerListenSocketPath, resolveBrokerSocketPathForBaseUrl } from "./broker-socket-path.js";

const KEYS = [
  "HOME", "OPENSCOUT_HOME", "OPENSCOUT_STATE_DIR", "OPENSCOUT_INSTANCE", "OPENSCOUT_INSTANCE_ROOT", "OPENSCOUT_INSTANCE_PORT_BASE",
  "OPENSCOUT_BROKER_HOST", "OPENSCOUT_BROKER_PORT", "OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_SOCKET_PATH",
  "OPENSCOUT_SOCKET_DIR", "OPENSCOUT_SUPPORT_DIRECTORY",
] as const;
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "openscout-socket-path-"));
  process.env.HOME = home;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
});

function writePort(port: number): void {
  mkdirSync(join(home, ".openscout"), { recursive: true });
  writeFileSync(join(home, ".openscout", "config.json"), JSON.stringify({ version: 1, ports: { broker: port } }));
}

test("the per-call lookup agrees with the service config", () => {
  const environments: Array<Record<string, string>> = [
    {},
    { OPENSCOUT_INSTANCE: "dev", OPENSCOUT_INSTANCE_PORT_BASE: "24500" },
    { OPENSCOUT_BROKER_PORT: "32109" },
    { OPENSCOUT_BROKER_SOCKET_PATH: join(home, "custom.sock") },
    { OPENSCOUT_SUPPORT_DIRECTORY: join(home, "support") },
    { OPENSCOUT_SUPPORT_DIRECTORY: "/opt/openscout-support" },
    { OPENSCOUT_STATE_DIR: "/opt/openscout-state", OPENSCOUT_SUPPORT_DIRECTORY: join(home, "support") },
  ];
  for (const environment of environments) {
    Object.assign(process.env, environment);
    const config = resolveBrokerServiceConfig();
    expect(resolveBrokerListenPort()).toBe(config.brokerPort);
    expect(resolveBrokerListenSocketPath()).toBe(config.brokerSocketPath);
    expect(resolveBrokerSocketPathForBaseUrl(`http://127.0.0.1:${config.brokerPort}`)).toBe(config.brokerSocketPath);
    for (const key of Object.keys(environment)) delete process.env[key];
  }
});

test("follows a broker that comes back on another port, and never maps another address to the socket", () => {
  writePort(32109);
  const socket = resolveBrokerSocketPathForBaseUrl("http://127.0.0.1:32109");
  expect(socket).toEndWith("broker.sock");

  writePort(32110);
  expect(resolveBrokerSocketPathForBaseUrl("http://127.0.0.1:32109")).toBeNull();
  expect(resolveBrokerSocketPathForBaseUrl("http://127.0.0.1:32110")).toBe(socket);
  expect(resolveBrokerSocketPathForBaseUrl("http://peer.example.test:32110")).toBeNull();
  expect(resolveBrokerSocketPathForBaseUrl("https://127.0.0.1:32110")).toBeNull();
});
