/**
 * The Claude sign-in token for runs Scout starts itself.
 *
 * Claude Code's stored login has a time limit and needs a person to renew it.
 * `claude setup-token` makes a long-lived token for unattended work, which
 * Claude reads from CLAUDE_CODE_OAUTH_TOKEN. A runtime started by launchd has a
 * fixed environment, so that variable never reaches it. Storing the token in
 * the Keychain under the same name, where the `secret` command reads it, is the
 * opt-in: with no entry, a run starts on the stored login as before.
 *
 * The value goes only into the child's environment. It never enters argv, logs
 * or records, and it is registered for redaction. A terminal launch reads the
 * value in its own shell, so no launch file holds it either.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerSecretValue } from "./secret-redaction.js";

export const CLAUDE_TOKEN_KEY = "CLAUDE_CODE_OAUTH_TOKEN";
/** Absolute path of the `secret` command. Set it empty to turn the lookup off. */
export const SECRET_COMMAND_ENV = "OPENSCOUT_SECRET_BIN";

type Env = Record<string, string | undefined>;

/**
 * Settings that already choose how Claude signs in. A custom base URL or a
 * provider switch means the token would go somewhere it was not made for, and
 * a config directory selects an account whose own login must stand.
 */
const CHOSEN_SIGN_IN = [
  CLAUDE_TOKEN_KEY,
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
] as const;

/**
 * Claude's own address. A Claude desktop session puts it in its environment, and
 * a runtime or tmux server started from there passes it on. It chooses nothing.
 */
const DEFAULT_BASE_URL = /^https:\/\/api\.anthropic\.com\/?$/;

function choosesSignIn(env: Env): boolean {
  return CHOSEN_SIGN_IN.some((name) => {
    const value = env[name]?.trim();
    return Boolean(value) && !(name === "ANTHROPIC_BASE_URL" && DEFAULT_BASE_URL.test(value!));
  });
}

const TOKEN = /^[\x21-\x7e]{8,4096}$/;
const OUTPUT_LIMIT = 8_192;
const CACHE_MS = 60_000;

type Read = { status: "missing-command" } | { status: "done"; value: string | null };

function readSecret(command: string, timeoutMs: number): Promise<Read> {
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const child = spawn(command, ["get", CLAUDE_TOKEN_KEY], { detached, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let settled = false;
    const finish = (read: Read) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(read);
    };
    const stop = () => {
      try {
        if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish({ status: "done", value: null });
    };
    const timer = setTimeout(stop, timeoutMs);
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? { status: "missing-command" } : { status: "done", value: null });
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > OUTPUT_LIMIT) stop();
    });
    child.on("close", (code) => {
      const value = output.trim();
      finish({ status: "done", value: code === 0 && TOKEN.test(value) ? value : null });
    });
  });
}

function secretCommands(env: Env): string[] {
  const override = env[SECRET_COMMAND_ENV];
  if (override !== undefined) return override.trim() ? [override.trim()] : [];
  // Tests must not read the Keychain of the person who runs them.
  if (env.NODE_ENV === "test" || process.env.NODE_ENV === "test") return [];
  if (process.platform !== "darwin") return [];
  return ["secret", join(homedir(), ".local", "bin", "secret")];
}

const cache = new Map<string, { until: number; value: Promise<string | null> }>();

async function lookUp(commands: string[], timeoutMs: number): Promise<string | null> {
  for (const command of commands) {
    const read = await readSecret(command, timeoutMs);
    if (read.status === "done") {
      registerSecretValue(read.value, "claude:keychain");
      return read.value;
    }
  }
  return null;
}

/**
 * Add the stored Claude token to a run's environment. Returns `env` itself when
 * it already chooses a sign-in, or when there is no token to add. Never throws:
 * a failed lookup leaves the run on the stored login.
 */
export async function withClaudeCredential<T extends Env>(
  env: T,
  options: { timeoutMs?: number; cacheMs?: number } = {},
): Promise<T> {
  const token = await storedClaudeToken(env, options);
  return token ? { ...env, [CLAUDE_TOKEN_KEY]: token } : env;
}

/**
 * Shell lines that make an interactive Claude launch use the stored token. The
 * launch shell reads the token itself, and only when its own environment does
 * not choose a sign-in. Empty when no token can be read now, so a launch never
 * waits on a missing or stuck lookup.
 */
export async function claudeCredentialShellDirectives(
  env: Env = process.env,
  options: { timeoutMs?: number; cacheMs?: number } = {},
): Promise<string[]> {
  if (!await storedClaudeToken(env, options)) return [];
  const chosen = CHOSEN_SIGN_IN.map((name) => `\${${name === "ANTHROPIC_BASE_URL" ? "scout_base_url" : name}:-}`).join("");
  const commands = secretCommands(env).map(shellQuote).join(" ");
  return [
    'scout_base_url="${ANTHROPIC_BASE_URL:-}"',
    'case "$scout_base_url" in https://api.anthropic.com|https://api.anthropic.com/) scout_base_url="" ;; esac',
    `if [ -z "${chosen}" ]; then`,
    `  for scout_secret in ${commands}; do`,
    `    scout_claude_token="$("$scout_secret" get ${CLAUDE_TOKEN_KEY} </dev/null 2>/dev/null)" || scout_claude_token=""`,
    `    case "$scout_claude_token" in ""|*[[:space:]]*) continue ;; esac`,
    `    export ${CLAUDE_TOKEN_KEY}="$scout_claude_token"`,
    "    break",
    "  done",
    "  unset scout_secret scout_claude_token",
    "fi",
    "unset scout_base_url",
  ];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function storedClaudeToken(
  env: Env,
  options: { timeoutMs?: number; cacheMs?: number },
): Promise<string | null> {
  if (choosesSignIn(env)) return null;
  const commands = secretCommands(env);
  if (commands.length === 0) return null;
  const key = commands.join("\n");
  let entry = cache.get(key);
  if (!entry || entry.until <= Date.now()) {
    entry = {
      until: Date.now() + (options.cacheMs ?? CACHE_MS),
      value: lookUp(commands, options.timeoutMs ?? 5_000).catch(() => null),
    };
    cache.set(key, entry);
  }
  return entry.value;
}
