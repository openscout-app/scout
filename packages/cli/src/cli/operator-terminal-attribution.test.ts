import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptOperatorTerminalKey,
  isOperatorTerminal,
  shouldAdoptOperatorTerminalKey,
} from "./operator-terminal-attribution.ts";

const tty = { stdinIsTty: true, stdoutIsTty: true };

describe("isOperatorTerminal", () => {
  test("a plain terminal with a TTY counts", () => {
    expect(isOperatorTerminal({ env: {}, ...tty })).toBe(true);
    expect(isOperatorTerminal({ env: {}, stdinIsTty: true, stdoutIsTty: false })).toBe(true);
    expect(isOperatorTerminal({ env: {}, stdinIsTty: false, stdoutIsTty: true })).toBe(true);
  });

  test("no TTY on stdin or stdout never counts", () => {
    expect(isOperatorTerminal({ env: {}, stdinIsTty: false, stdoutIsTty: false })).toBe(false);
  });

  test("a coding-agent host never counts", () => {
    expect(isOperatorTerminal({ env: { CLAUDECODE: "1" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { CODEX_THREAD_ID: "thread-1" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { OPENSCOUT_MANAGED_AGENT: "1" }, ...tty })).toBe(false);
  });

  test("OPENSCOUT_AGENT never counts", () => {
    expect(isOperatorTerminal({ env: { OPENSCOUT_AGENT: "builder" }, ...tty })).toBe(false);
  });

  test("a Herdr agent name never counts", () => {
    expect(isOperatorTerminal({ env: { HERDR_ENV: "1", HERDR_PANE_ID: "p1", HERDR_AGENT_NAME: "vera" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { HERDR_AGENT_NAME: "vera" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { HERDR_ENV: "1", HERDR_PANE_ID: "p1" }, ...tty })).toBe(true);
  });
});

describe("shouldAdoptOperatorTerminalKey", () => {
  test("serving and supervising commands never adopt", () => {
    for (const command of ["mcp", "server", "web", "pair", "up", "restart", "hook", "permission-hook", "statusline"]) {
      expect(shouldAdoptOperatorTerminalKey(command, { env: {}, ...tty })).toBe(false);
    }
    expect(shouldAdoptOperatorTerminalKey("ask", { env: {}, ...tty })).toBe(true);
  });

  test("an explicit OPENSCOUT_ATTRIBUTION_KEY_FILE keeps today's path", () => {
    expect(shouldAdoptOperatorTerminalKey("ask", { env: { OPENSCOUT_ATTRIBUTION_KEY_FILE: "/k" }, ...tty })).toBe(false);
  });
});

describe("adoptOperatorTerminalKey", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function keyFile(mode = 0o600): string {
    const dir = mkdtempSync(join(tmpdir(), "scout-operator-terminal-"));
    dirs.push(dir);
    const file = join(dir, "operator-attribution.key");
    writeFileSync(file, `${"ab".repeat(32)}\n`, { mode });
    chmodSync(file, mode);
    return file;
  }
  function fakes(file: string, probe: () => Promise<unknown> = async () => ({})) {
    const calls: { adopted: Array<{ env: Record<string, string | undefined>; onlyFor?: string }>; forgot: number } = { adopted: [], forgot: 0 };
    return {
      calls,
      deps: {
        keyFile: () => file,
        brokerUrl: () => "http://127.0.0.1:24400",
        socketPath: () => null,
        adopt: (env: Record<string, string | undefined> = {}, options: { onlyFor?: string } = {}) => {
          calls.adopted.push({ env: { ...env }, onlyFor: options.onlyFor });
          return true;
        },
        forget: () => { calls.forgot++; },
        probe,
      },
    };
  }

  test("adopts the setup key for the selected broker only, without touching the environment", async () => {
    const file = keyFile();
    const env: NodeJS.ProcessEnv = {};
    const { calls, deps } = fakes(file);
    expect(await adoptOperatorTerminalKey("ask", { env, ...tty }, deps)).toBe("adopted");
    expect(calls.adopted).toEqual([{ env: { OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, onlyFor: "http://127.0.0.1:24400" }]);
    expect(env).toEqual({});
  });

  test("no TTY: nothing is read", async () => {
    const { calls, deps } = fakes(keyFile());
    expect(await adoptOperatorTerminalKey("ask", { env: {}, stdinIsTty: false, stdoutIsTty: false }, deps)).toBe("skipped");
    expect(calls.adopted).toEqual([]);
  });

  test("a missing key file is not an error", async () => {
    const { calls, deps } = fakes("/nonexistent/operator-attribution.key");
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, deps)).toBe("no-key");
    expect(calls.adopted).toEqual([]);
  });

  test("an unreadable key file is not an error", async () => {
    const file = keyFile(0o644);
    const { deps } = fakes(file);
    let forgot = 0;
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, {
      ...deps,
      adopt: () => { throw new Error("local administration key requires an owner-only regular file"); },
      forget: () => { forgot++; },
    })).toBe("unreadable");
    expect(forgot).toBe(1);
  });

  test("a broker that refuses the proof leaves the command unsigned", async () => {
    const { calls, deps } = fakes(keyFile(), async () => { throw new Error("invalid_local_admin_proof"); });
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, deps)).toBe("refused");
    expect(calls.forgot).toBe(1);
  });
});
