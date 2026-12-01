import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN_KEY, SECRET_COMMAND_ENV, withClaudeCredential } from "./claude-credential.js";
import { redactSecrets } from "./secret-redaction.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fakeSecret(body: string): { command: string; calls: () => string[] } {
  const directory = mkdtempSync(join(tmpdir(), "claude-credential-"));
  directories.push(directory);
  const command = join(directory, "secret");
  const log = join(directory, "calls");
  writeFileSync(log, "");
  writeFileSync(command, `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`);
  chmodSync(command, 0o755);
  return { command, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

describe("withClaudeCredential", () => {
  test("adds the stored token, reads it once, and registers it for redaction", async () => {
    const secret = fakeSecret("echo fake-claude-token-one");
    const env = { PATH: "/bin", [SECRET_COMMAND_ENV]: secret.command };
    const [first, second] = await Promise.all([withClaudeCredential(env), withClaudeCredential(env)]);
    expect(first).toEqual({ ...env, [CLAUDE_TOKEN_KEY]: "fake-claude-token-one" });
    expect(second).toEqual(first);
    expect(env).not.toHaveProperty(CLAUDE_TOKEN_KEY);
    expect(secret.calls()).toEqual([`get ${CLAUDE_TOKEN_KEY}`]);
    expect(redactSecrets("token fake-claude-token-one")).not.toContain("fake-claude-token-one");
  });

  test("reads a replaced token after the cache ends", async () => {
    const secret = fakeSecret("echo fake-claude-token-old");
    const env = { [SECRET_COMMAND_ENV]: secret.command };
    await withClaudeCredential(env, { cacheMs: 0 });
    await withClaudeCredential(env, { cacheMs: 0 });
    expect(secret.calls()).toHaveLength(2);
  });

  test.each([
    CLAUDE_TOKEN_KEY,
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CONFIG_DIR",
  ])("leaves a run that sets %s alone", async (name) => {
    const secret = fakeSecret("echo fake-claude-token-two");
    const env = { [name]: "chosen", [SECRET_COMMAND_ENV]: secret.command };
    expect(await withClaudeCredential(env)).toBe(env);
    expect(secret.calls()).toEqual([]);
  });

  test.each([
    ["no entry", "exit 1"],
    ["an empty entry", "echo"],
    ["a value that is not a token", "echo 'two words here'"],
    ["too much output", "head -c 20000 /dev/zero | tr '\\0' a"],
  ])("stays on the stored login with %s", async (_name, body) => {
    const env = { [SECRET_COMMAND_ENV]: fakeSecret(body).command };
    expect(await withClaudeCredential(env)).toBe(env);
  });

  test("stays on the stored login when the command hangs or is missing", async () => {
    const hung = { [SECRET_COMMAND_ENV]: fakeSecret("sleep 30").command };
    const started = Date.now();
    expect(await withClaudeCredential(hung, { timeoutMs: 100 })).toBe(hung);
    expect(Date.now() - started).toBeLessThan(5_000);
    const missing = { [SECRET_COMMAND_ENV]: "/nonexistent/secret" };
    expect(await withClaudeCredential(missing)).toBe(missing);
  });

  test("does no lookup when it is turned off, or by default under test", async () => {
    const off = { [SECRET_COMMAND_ENV]: "" };
    expect(await withClaudeCredential(off)).toBe(off);
    const bare = { NODE_ENV: "test" };
    expect(await withClaudeCredential(bare)).toBe(bare);
  });
});
