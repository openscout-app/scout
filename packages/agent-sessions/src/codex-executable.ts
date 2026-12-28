import { execFile, execFileSync, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export type CodexExecutableSource =
  | "env:OPENSCOUT_CODEX_BIN"
  | "env:CODEX_BIN"
  | "codex_app_bundle"
  | "path"
  | "common"
  | "fallback";

export type CodexExecutableCandidate = {
  path: string;
  source: CodexExecutableSource;
  executable: boolean;
  version: string | null;
  versionRaw: string | null;
};

export type CodexExecutableInventory = {
  selectedPath: string;
  selected: CodexExecutableCandidate | null;
  candidates: CodexExecutableCandidate[];
};

type CandidateInput = {
  path: string;
  source: CodexExecutableSource;
};

function isExecutable(filePath: string | undefined): boolean {
  if (!filePath) return false;
  if (filePath === "codex") return true;

  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readCodexVersion(candidate: string, env: Record<string, string | undefined>): { version: string | null; versionRaw: string | null } {
  if (!isExecutable(candidate)) {
    return { version: null, versionRaw: null };
  }

  try {
    const raw = execFileSync(candidate, ["--version"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    }).trim();
    const version = raw.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
    return { version, versionRaw: raw || null };
  } catch {
    return { version: null, versionRaw: null };
  }
}

function uniqueCandidates(candidates: CandidateInput[]): CandidateInput[] {
  const seen = new Set<string>();
  const unique: CandidateInput[] = [];
  for (const candidate of candidates) {
    if (!candidate.path || seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    unique.push(candidate);
  }
  return unique;
}

function codexAppBundleCandidates(env: Record<string, string | undefined>): CandidateInput[] {
  const appNames = ["Codex.app", "ChatGPT.app"];
  const candidates = appNames.flatMap((appName) =>
    ["/Applications", join(env.HOME ?? "", "Applications")].flatMap((directory): CandidateInput[] => {
      const resources = join(directory, appName, "Contents", "Resources");
      return [
        { path: join(resources, "codex"), source: "codex_app_bundle" },
        { path: join(resources, "codex-cli", "bin", "codex"), source: "codex_app_bundle" },
      ];
    }),
  );
  return candidates.filter((candidate) => candidate.path.trim().length > 0);
}

function pathCandidates(env: Record<string, string | undefined>): CandidateInput[] {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => ({
      path: join(directory, "codex"),
      source: "path" as const,
    }));
}

function commonCandidates(env: Record<string, string | undefined>): CandidateInput[] {
  return [
    `${env.HOME ?? ""}/.local/bin`,
    `${env.HOME ?? ""}/.bun/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]
    .filter(Boolean)
    .map((directory) => ({
      path: join(directory, "codex"),
      source: "common" as const,
    }));
}

export function resolveCodexExecutableCandidateInputs(
  env: Record<string, string | undefined> = process.env,
): CandidateInput[] {
  const explicit: CandidateInput[] = [];
  if (env.OPENSCOUT_CODEX_BIN) {
    explicit.push({ path: env.OPENSCOUT_CODEX_BIN, source: "env:OPENSCOUT_CODEX_BIN" });
  }
  if (env.CODEX_BIN) {
    explicit.push({ path: env.CODEX_BIN, source: "env:CODEX_BIN" });
  }

  return uniqueCandidates([
    ...explicit,
    ...codexAppBundleCandidates(env),
    ...pathCandidates(env),
    ...commonCandidates(env),
    { path: "codex", source: "fallback" },
  ]);
}

export function resolveCodexExecutableCandidates(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return resolveCodexExecutableCandidateInputs(env).map((candidate) => candidate.path);
}

/**
 * Candidates that exist and may run, in search order. It never starts Codex,
 * so an availability check on a request or timer path costs a few `access`
 * calls instead of one blocking `codex --version` per candidate.
 */
export function listExecutableCodexCandidates(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return resolveCodexExecutableCandidates(env).filter(isExecutable);
}

function parseVersion(value: string | null): { major: number; minor: number; patch: number; prerelease: string | null } | null {
  if (!value) return null;
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

function compareVersions(left: string | null, right: string | null): number {
  const lhs = parseVersion(left);
  const rhs = parseVersion(right);
  if (!lhs && !rhs) return 0;
  if (!lhs) return -1;
  if (!rhs) return 1;

  for (const key of ["major", "minor", "patch"] as const) {
    if (lhs[key] !== rhs[key]) {
      return lhs[key] - rhs[key];
    }
  }

  if (lhs.prerelease === rhs.prerelease) return 0;
  if (!lhs.prerelease) return 1;
  if (!rhs.prerelease) return -1;
  return lhs.prerelease.localeCompare(rhs.prerelease, "en", { numeric: true });
}

function sourceRank(source: CodexExecutableSource): number {
  switch (source) {
    case "env:OPENSCOUT_CODEX_BIN":
      return 0;
    case "env:CODEX_BIN":
      return 1;
    case "codex_app_bundle":
      return 2;
    case "path":
      return 3;
    case "common":
      return 4;
    case "fallback":
      return 5;
  }
}

function selectCodexCandidate(candidates: CodexExecutableCandidate[]): CodexExecutableCandidate | null {
  const executable = candidates.filter((candidate) => candidate.executable);
  if (executable.length === 0) return null;

  const explicit = executable.find((candidate) =>
    candidate.source === "env:OPENSCOUT_CODEX_BIN" || candidate.source === "env:CODEX_BIN"
  );
  if (explicit) return explicit;

  return executable
    .slice()
    .sort((left, right) => {
      const versionComparison = compareVersions(right.version, left.version);
      if (versionComparison !== 0) return versionComparison;
      return sourceRank(left.source) - sourceRank(right.source);
    })[0] ?? null;
}

export function resolveCodexExecutableInventory(
  env: Record<string, string | undefined> = process.env,
): CodexExecutableInventory {
  const candidates = resolveCodexExecutableCandidateInputs(env).map((candidate) => {
    const executable = isExecutable(candidate.path);
    const version = readCodexVersion(candidate.path, env);
    return {
      ...candidate,
      executable,
      version: version.version,
      versionRaw: version.versionRaw,
    };
  });
  const selected = selectCodexCandidate(candidates);
  return {
    selectedPath: selected?.path ?? "codex",
    selected,
    candidates,
  };
}

/** Full inventory with the synchronous inventory's ordering, metadata and deadline.
 * Unlike the path-only selector, explicit overrides do not skip version probes.
 */
export async function resolveCodexExecutableInventoryAsync(
  env: Record<string, string | undefined> = process.env,
  options: { signal?: AbortSignal } = {},
): Promise<CodexExecutableInventory> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const capturedEnv = { ...env };
  const candidates: CodexExecutableCandidate[] = [];
  for (const candidate of resolveCodexExecutableCandidateInputs(capturedEnv)) {
    signal?.throwIfAborted();
    const executable = isExecutable(candidate.path);
    const raw = executable ? await new Promise<string | null>((resolve, reject) => {
      const child = spawn(candidate.path, ["--version"], {
        env: capturedEnv, stdio: ["ignore", "pipe", "ignore"], signal,
      });
      let failed = false;
      let size = 0;
      const chunks: Buffer[] = [];
      // Match execFileSync's existing default stdout budget and 3s deadline.
      const timer = setTimeout(() => { failed = true; child.kill(); }, 3_000);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) { failed = true; child.kill(); }
        else chunks.push(chunk);
      });
      child.once("error", () => { failed = true; });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (signal?.aborted) { reject(signal.reason); return; }
        resolve(failed || code !== 0 ? null : Buffer.concat(chunks).toString("utf8").trim() || null);
      });
    }) : null;
    signal?.throwIfAborted();
    candidates.push({
      ...candidate, executable,
      version: raw?.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null,
      versionRaw: raw,
    });
  }
  const selected = selectCodexCandidate(candidates);
  return { selectedPath: selected?.path ?? "codex", selected, candidates };
}

export function resolveCodexExecutable(env: Record<string, string | undefined> = process.env): string {
  return resolveCodexExecutableInventory(env).selectedPath;
}

/** Same selection policy, with concurrent bounded probes for request paths. */
export async function resolveCodexExecutableAsync(
  env: Record<string, string | undefined> = process.env,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const inputs = resolveCodexExecutableCandidateInputs(env);
  // Explicit overrides win regardless of version; unrelated slow binaries
  // must not delay or change that choice.
  const explicit = inputs.find((candidate) => (candidate.source === "env:OPENSCOUT_CODEX_BIN" || candidate.source === "env:CODEX_BIN") && isExecutable(candidate.path));
  if (explicit) return explicit.path;
  const candidates = await Promise.all(inputs.map(async (candidate): Promise<CodexExecutableCandidate> => {
    const executable = isExecutable(candidate.path);
    const probe = (timeout: number) => new Promise<string | null>((resolve) => {
      execFile(candidate.path, ["--version"], { env, signal, timeout, killSignal: "SIGKILL", maxBuffer: 4_096, encoding: "utf8" }, (error, stdout) => {
        resolve(error ? null : stdout.trim());
      });
    });
    const timeout = options.timeoutMs ?? 3_000;
    const deadline = performance.now() + timeout;
    const versionPattern = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;
    let raw = executable ? await probe(timeout) : null;
    // A single failed bundle probe can send a session to an older PATH CLI
    // with a different model list. Retry once within the original deadline.
    if (executable && candidate.source === "codex_app_bundle" && !versionPattern.test(raw ?? "")) {
      signal?.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining > 0) raw = await probe(remaining);
    }
    const version = raw?.match(versionPattern)?.[1] ?? null;
    return { ...candidate, executable, version, versionRaw: raw || null };
  }));
  signal?.throwIfAborted();
  return selectCodexCandidate(candidates)?.path ?? "codex";
}
