import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN_KEY, SECRET_COMMAND_ENV, claudeCredentialShellDirectives, withClaudeCredential } from "./claude-credential.js";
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
    expect<unknown>(first).toEqual({ ...env, [CLAUDE_TOKEN_KEY]: "fake-claude-token-one" });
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

describe("claudeCredentialShellDirectives", () => {
  async function run(lines: string[], env: Record<string, string> = {}): Promise<string> {
    const script = ["set -uo pipefail", ...lines, `printf '%s|%s' "\${${CLAUDE_TOKEN_KEY}:-none}" "\${scout_claude_token:-unset}"`].join("\n");
    const shell = Bun.spawn(["bash", "-c", script], { env: { PATH: "/usr/bin:/bin", ...env } });
    const output = await new Response(shell.stdout).text();
    expect(await shell.exited).toBe(0);
    return output;
  }

  test("the launch shell reads the token, and the lines never hold it", async () => {
    const lines = await claudeCredentialShellDirectives({ [SECRET_COMMAND_ENV]: fakeSecret("echo fake-claude-token-shell").command });
    expect(lines.join("\n")).not.toContain("fake-claude-token-shell");
    expect(await run(lines)).toBe("fake-claude-token-shell|unset");
  });

  test("quotes the command and leaves a pane that chose its sign-in alone", async () => {
    const directory = join(mkdtempSync(join(tmpdir(), "claude credential's-")));
    directories.push(directory);
    const command = join(directory, "secret");
    writeFileSync(command, "#!/bin/sh\necho fake-claude-token-quoted\n");
    chmodSync(command, 0o755);
    const lines = await claudeCredentialShellDirectives({ [SECRET_COMMAND_ENV]: command });
    expect(await run(lines)).toBe("fake-claude-token-quoted|unset");
    expect(await run(lines, { ANTHROPIC_API_KEY: "chosen" })).toBe("none|unset");
    expect(await run(lines, { [CLAUDE_TOKEN_KEY]: "mine" })).toBe("mine|unset");
  });

  test("Claude's own address is not a chosen sign-in, and any other address is", async () => {
    const command = fakeSecret("echo fake-claude-token-address").command;
    for (const address of ["https://api.anthropic.com", "https://api.anthropic.com/"]) {
      const env = { ANTHROPIC_BASE_URL: address, [SECRET_COMMAND_ENV]: command };
      expect((await withClaudeCredential(env) as Record<string, string>)[CLAUDE_TOKEN_KEY]).toBe("fake-claude-token-address");
      const lines = await claudeCredentialShellDirectives(env);
      expect(await run(lines, { ANTHROPIC_BASE_URL: address })).toBe("fake-claude-token-address|unset");
      for (const other of ["https://proxy.example", "https://api.anthropic.com.example", "http://api.anthropic.com"]) {
        expect(await run(lines, { ANTHROPIC_BASE_URL: other })).toBe("none|unset");
        const chosen = { ANTHROPIC_BASE_URL: other, [SECRET_COMMAND_ENV]: command };
        expect(await withClaudeCredential(chosen)).toBe(chosen);
      }
    }
  });

  test("a token that goes away before launch leaves the stored login", async () => {
    const secret = fakeSecret('[ -e "$0.gone" ] && exit 1\necho fake-claude-token-gone');
    const lines = await claudeCredentialShellDirectives({ [SECRET_COMMAND_ENV]: secret.command });
    writeFileSync(`${secret.command}.gone`, "");
    expect(await run(lines)).toBe("none|unset");
  });

  test.each([
    ["no stored token", { [SECRET_COMMAND_ENV]: "/nonexistent/secret" }],
    ["the lookup turned off", { [SECRET_COMMAND_ENV]: "" }],
    ["a chosen sign-in", { ANTHROPIC_API_KEY: "chosen", [SECRET_COMMAND_ENV]: "/bin/echo" }],
  ])("adds nothing with %s", async (_name, env) => {
    expect(await claudeCredentialShellDirectives(env as Record<string, string>)).toEqual([]);
  });
});
