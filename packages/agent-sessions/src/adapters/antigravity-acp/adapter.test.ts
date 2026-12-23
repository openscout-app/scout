import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter } from "./adapter.js";
import {
  antigravityAppDataDirFromArgs,
  resolveAntigravityAcpLaunch,
  resolveAntigravitySessionAppDataDir,
} from "./app-data-dir.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ModelSelection = Array<{ id: string; currentValue: string }>;

function fixture({ model, selected, nativeSessionId, signedOut, reasoningEffort, home, appDataDir }: {
  model?: string;
  selected?: ModelSelection;
  nativeSessionId?: string;
  signedOut?: boolean;
  reasoningEffort?: string;
  home?: string;
  appDataDir?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scout-antigravity-"));
  roots.push(dir);
  const log = join(dir, "methods");
  const command = join(dir, "agy-fixture");
  writeFileSync(command, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(process.env.METHOD_LOG, JSON.stringify({ method, params, args: process.argv.slice(2) }) + "\\n");
  if (process.env.SIGNED_OUT && ["session/new", "session/resume"].includes(method)) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }));
    continue;
  }
  const result = method === "initialize"
    ? { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [{ id: "oauth-personal" }] }
    : method === "session/set_config_option"
      ? { configOptions: process.env.SELECTION ? JSON.parse(process.env.SELECTION) : [{ id: params.configId, currentValue: params.value }] }
      : { sessionId: "native-session" };
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}`, { mode: 0o700 });
  return {
    adapter: createAdapter({
      sessionId: "scout-session", name: "Antigravity", cwd: dir,
      env: {
        METHOD_LOG: log,
        ...(home ? { HOME: home } : {}),
        ...(signedOut ? { SIGNED_OUT: "1" } : {}),
        ...(selected ? { SELECTION: JSON.stringify(selected) } : {}),
      },
      options: { command, model, reasoningEffort, sessionId: nativeSessionId, appDataDir, startupTimeoutMs: 3000 },
    }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

test("starts the native stdio harness using its Google login and default model", async () => {
  const { adapter, calls } = fixture();
  try {
    await adapter.start();
    expect(calls()[0].args).toEqual(["acp", "--stdio"]);
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/new"]);
  } finally { await adapter.shutdown(); }
});

test("selects the exact native model after resuming a saved session", async () => {
  const { adapter, calls } = fixture({ model: "gemini-fixture", nativeSessionId: "native-session" });
  try {
    await adapter.start();
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/resume", "session/set_config_option"]);
    expect(calls().at(-1).params).toMatchObject({ sessionId: "native-session", configId: "model", value: "gemini-fixture" });
  } finally { await adapter.shutdown(); }
});

test("rejects an unconfirmed model before sending any prompt", async () => {
  const { adapter, calls } = fixture({ model: "gemini-fixture", selected: [{ id: "model", currentValue: "other-model" }] });
  try {
    await expect(adapter.start()).rejects.toThrow("did not confirm model");
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/new", "session/set_config_option"]);
  } finally { await adapter.shutdown(); }
});

test.each([
  ["gemini-4-neon", "medium", true],
  ["gemini-4-neon", "high", false],
  ["gemini-4-argon", "medium", false],
] as const)("checks the native model family %s and thought level %s", async (family, level, matches) => {
  const { adapter, calls } = fixture({ model: "gemini-4-neon-medium", selected: [
    { id: "model", currentValue: family },
    { id: "thought_level", currentValue: level },
  ] });
  try {
    if (matches) await adapter.start();
    else await expect(adapter.start()).rejects.toThrow("did not confirm model");
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/new", "session/set_config_option"]);
  } finally { await adapter.shutdown(); }
});

test.each(["high", "low"])("requires confirmation of effort alone on a resumed session (%s)", async level => {
  const { adapter, calls } = fixture({ nativeSessionId: "native-session", reasoningEffort: "high",
    selected: [{ id: "thought_level", currentValue: level }] });
  try {
    if (level === "high") await adapter.start();
    else await expect(adapter.start()).rejects.toThrow('did not confirm effort "high"');
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/resume", "session/set_config_option"]);
    expect(calls().at(-1).params).toEqual({ sessionId: "native-session", configId: "thought_level", value: "high" });
  } finally { await adapter.shutdown(); }
});

test.each([undefined, "native-session"])("returns the login command without substituting another session (%s)", async nativeSessionId => {
  const { adapter, calls } = fixture({ signedOut: true, nativeSessionId });
  try {
    await expect(adapter.start()).rejects.toThrow("agy acp --login");
    expect(calls().map(call => call.method)).toEqual(["initialize", nativeSessionId ? "session/resume" : "session/new"]);
  } finally { await adapter.shutdown(); }
});

test("passes --app-data-dir antigravity when resuming a desktop Antigravity conversation", async () => {
  const home = mkdtempSync(join(tmpdir(), "scout-agy-desktop-home-"));
  roots.push(home);
  const desktopConvDir = join(home, ".gemini", "antigravity", "conversations");
  mkdirSync(desktopConvDir, { recursive: true });
  writeFileSync(join(desktopConvDir, "desktop-session.db"), "");

  const { adapter, calls } = fixture({ nativeSessionId: "desktop-session", home });
  try {
    await adapter.start();
    expect(calls()[0].args).toEqual(["acp", "--stdio", "--app-data-dir", "antigravity"]);
    expect(calls().map(call => call.method)).toEqual(["initialize", "session/resume"]);
  } finally { await adapter.shutdown(); }
});

test("passes --app-data-dir antigravity-ide when only an IDE brain directory exists", async () => {
  const home = mkdtempSync(join(tmpdir(), "scout-agy-ide-home-"));
  roots.push(home);
  mkdirSync(join(home, ".gemini", "antigravity-ide", "brain", "ide-session"), { recursive: true });

  const { adapter, calls } = fixture({ nativeSessionId: "ide-session", home });
  try {
    await adapter.start();
    expect(calls()[0].args).toEqual(["acp", "--stdio", "--app-data-dir", "antigravity-ide"]);
  } finally { await adapter.shutdown(); }
});

test("keeps default args for CLI conversations and rejects unsafe appDataDir overrides", () => {
  const home = mkdtempSync(join(tmpdir(), "scout-agy-resolve-"));
  roots.push(home);
  const cliConv = join(home, ".gemini", "antigravity-cli", "conversations", "shared-id.db");
  const desktopConv = join(home, ".gemini", "antigravity", "conversations", "shared-id.db");
  mkdirSync(join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  mkdirSync(join(home, ".gemini", "antigravity", "conversations"), { recursive: true });
  writeFileSync(cliConv, "");
  writeFileSync(desktopConv, "");
  utimesSync(cliConv, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  utimesSync(desktopConv, new Date(1_700_000_100_000), new Date(1_700_000_100_000));

  expect(resolveAntigravitySessionAppDataDir("shared-id", home)).toBe("antigravity");
  expect(resolveAntigravitySessionAppDataDir("../escape", home)).toBeNull();
  expect(antigravityAppDataDirFromArgs(["acp", "--stdio", "--app-data-dir=antigravity"])).toBe("antigravity");
  expect(antigravityAppDataDirFromArgs(["acp", "--stdio", "--app_data_dir", "../evil"])).toBeNull();
  expect(resolveAntigravityAcpLaunch({ sessionId: "missing", appDataDir: "../evil", home })).toEqual({
    args: ["acp", "--stdio"],
    appDataDir: "antigravity-cli",
  });
});
