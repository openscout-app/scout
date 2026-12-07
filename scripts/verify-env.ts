import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Isolated verification environment for Scout user-journey tests and repros.
 *
 * Guarantees that verification scripts never touch the developer's live Scout
 * runtime (`:43110`), `~/.openscout/state`, or personal harness configs
 * (`~/.claude`, `~/.codex`, `~/.gemini`).
 *
 * Usage:
 *   bun run scripts/verify-env.ts --check      # validate feature-map/ journeys
 *   bun run scripts/verify-env.ts --print-env  # create isolated env and print shell exports
 */

export const LIVE_OPERATOR_BROKER_PORT = 43110;
export const LIVE_OPERATOR_WEB_PORT = 43120;

export type VerifyEnvironment = {
  readonly id: string;
  readonly rootDir: string;
  readonly homeDir: string;
  readonly scoutHomeDir: string;
  readonly supportDir: string;
  readonly claudeSessionsDir: string;
  readonly claudeProjectsDir: string;
  readonly codexSessionsDir: string;
  readonly geminiConfigDir: string;
  readonly instanceName: string;
  readonly brokerPort: number;
  readonly webPort: number;
  readonly brokerUrl: string;
  env(overrides?: Record<string, string | undefined>): Record<string, string>;
  seedClaudeSession(input: {
    pid: number;
    sessionId: string;
    cwd: string;
    status?: "idle" | "busy" | "waiting";
    waitingFor?: string | null;
  }): Promise<string>;
  seedContinuationPolicy(policy: Record<string, unknown>): Promise<string>;
  cleanup(): Promise<void>;
};

async function allocateEphemeralPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

export async function createVerifyEnvironment(options: {
  prefix?: string;
  brokerPort?: number;
  webPort?: number;
} = {}): Promise<VerifyEnvironment> {
  const id = randomBytes(4).toString("hex");
  const rootDir = await mkdtemp(join(tmpdir(), `${options.prefix ?? "scout-verify"}-${id}-`));
  const homeDir = join(rootDir, "home");
  const scoutHomeDir = join(homeDir, ".openscout");
  const supportDir = join(scoutHomeDir, "state");
  const claudeSessionsDir = join(homeDir, ".claude", "sessions");
  const claudeProjectsDir = join(homeDir, ".claude", "projects");
  const codexSessionsDir = join(homeDir, ".codex", "sessions");
  const geminiConfigDir = join(homeDir, ".gemini", "config");
  const instanceName = `verify-${id}`;

  await Promise.all([
    mkdir(supportDir, { recursive: true }),
    mkdir(claudeSessionsDir, { recursive: true }),
    mkdir(claudeProjectsDir, { recursive: true }),
    mkdir(codexSessionsDir, { recursive: true }),
    mkdir(geminiConfigDir, { recursive: true }),
  ]);

  const brokerPort = options.brokerPort ?? await allocateEphemeralPort().catch(() => 25_000 + (Number.parseInt(id.slice(0, 4), 16) % 10_000));
  const webPort = options.webPort ?? await allocateEphemeralPort().catch(() => brokerPort + 1);
  if (brokerPort === LIVE_OPERATOR_BROKER_PORT || webPort === LIVE_OPERATOR_WEB_PORT) {
    await rm(rootDir, { recursive: true, force: true });
    throw new Error("Refusing to bind live operator ports in verify-env.");
  }
  const brokerUrl = `http://127.0.0.1:${brokerPort}`;

  return {
    id,
    rootDir,
    homeDir,
    scoutHomeDir,
    supportDir,
    claudeSessionsDir,
    claudeProjectsDir,
    codexSessionsDir,
    geminiConfigDir,
    instanceName,
    brokerPort,
    webPort,
    brokerUrl,
    env(overrides = {}) {
      const base: Record<string, string> = {
        HOME: homeDir,
        OPENSCOUT_HOME: scoutHomeDir,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDir,
        OPENSCOUT_INSTANCE: instanceName,
        OPENSCOUT_BROKER_HOST: "127.0.0.1",
        OPENSCOUT_BROKER_PORT: String(brokerPort),
        OPENSCOUT_BROKER_URL: brokerUrl,
        OPENSCOUT_WEB_PORT: String(webPort),
        SCOUT_DECISION_SYNTHESIS: "0",
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete base[key];
        else base[key] = value;
      }
      return base;
    },
    async seedClaudeSession(input) {
      const recordPath = join(claudeSessionsDir, `${input.pid}.json`);
      const now = Date.now();
      await writeFile(recordPath, `${JSON.stringify({
        pid: input.pid,
        sessionId: input.sessionId,
        cwd: input.cwd,
        startedAt: now,
        status: input.status ?? "idle",
        statusUpdatedAt: now,
        waitingFor: input.waitingFor ?? null,
      }, null, 2)}\n`, "utf8");
      return recordPath;
    },
    async seedContinuationPolicy(policy) {
      const policyPath = join(scoutHomeDir, "continuation-policy.json");
      await writeFile(policyPath, `${JSON.stringify({ version: 1, ...policy }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      return policyPath;
    },
    async cleanup() {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

const REQUIRED_JOURNEY_SECTIONS = [
  "## Entry points",
  "## Preconditions",
  "## Steps",
  "## Expected proof",
] as const;

const FORBIDDEN_JOURNEY_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "source file path", pattern: /\b(?:packages|apps|src)\/[A-Za-z0-9._/-]+\.(?:ts|tsx|js|mjs|swift|rs)\b/u },
  { label: "CSS selector", pattern: /\bdata-testid=|\.[a-z][a-z0-9-]+__[a-z0-9-]+/u },
];

/** Validate every selector-free journey file under `feature-map/journeys`. */
export async function validateFeatureMap(repoRoot: string): Promise<{ files: string[]; errors: string[] }> {
  const journeysDir = join(resolve(repoRoot), "feature-map", "journeys");
  const entries = (await readdir(journeysDir)).filter((name) => name.endsWith(".md")).sort();
  const errors: string[] = [];
  if (entries.length === 0) {
    errors.push("feature-map/journeys contains no journey files");
  }
  for (const name of entries) {
    const text = await readFile(join(journeysDir, name), "utf8");
    for (const heading of REQUIRED_JOURNEY_SECTIONS) {
      if (!text.includes(heading)) {
        errors.push(`feature-map/journeys/${name} is missing required section "${heading}"`);
      }
    }
    for (const rule of FORBIDDEN_JOURNEY_PATTERNS) {
      if (rule.pattern.test(text)) {
        errors.push(`feature-map/journeys/${name} contains forbidden ${rule.label}`);
      }
    }
  }
  return { files: entries, errors };
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--check")) {
    const result = await validateFeatureMap(process.cwd());
    if (result.errors.length > 0) {
      for (const error of result.errors) console.error(error);
      process.exit(1);
    }
    console.log(`feature-map check passed (${result.files.length} journeys)`);
  } else {
    const env = await createVerifyEnvironment();
    for (const [key, value] of Object.entries(env.env())) {
      console.log(`export ${key}=${JSON.stringify(value)}`);
    }
    if (!args.has("--keep") && !args.has("--print-env")) {
      await env.cleanup();
    }
  }
}
