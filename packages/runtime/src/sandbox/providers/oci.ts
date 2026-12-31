/**
 * OCI container sandbox provider (OrbStack, Docker Desktop, Colima, Linux dockerd/podman).
 *
 * Isolation model:
 * - Every lease container is labelled with `app.openscout.lease`, `app.openscout.node`,
 *   `app.openscout.gen`, and `app.openscout.profile` so startup reclamation finds
 *   orphaned containers regardless of local DB state.
 * - When `network === "none"`, the container runs with `--network none`.
 * - `egress_allowlist` and `proxied` credentials remain declared-only and are refused
 *   at create time until the per-lease egress sidecar is provisioned.
 * - Never bind-mounts `~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`, Keychain, or host
 *   worktrees. Only an isolated `harnessHomeHostDir` (observed transcripts) and an
 *   optional validated named `profileVolume` (`sandbox_signin`) may be mounted.
 */

import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSandboxProcess } from "../spawn.js";
import {
  SANDBOX_LABEL_KEYS,
  validateSandboxProfileConfig,
  type SandboxCapabilities,
  type SandboxCopyReceipt,
  type SandboxCredentialMode,
  type SandboxExecInput,
  type SandboxHandle,
  type SandboxNetwork,
  type SandboxNetworkResourceRecord,
  type SandboxProcess,
  type SandboxProvider,
  type SandboxProviderHealth,
  type SandboxResourceRecord,
  type SandboxSpec,
} from "@openscout/protocol";
import { execSystemFile } from "../../system-probes/exec.js";

export type OciCommandRunner = (
  binary: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type OciEgressAuthBridge = {
  /** Host Unix domain socket path mounted ONLY into the sidecar container (never the harness). */
  hostSocketPath: string;
  /**
   * Required revocation and cleanup callback invoked on create rollback, stop,
   * and destroy. Must close the host listener AND cancel all in-flight
   * credentialed/talkback work for the lease.
   */
  cleanup: () => Promise<void>;
};

export type OciEgressSidecarConfig = {
  /** Pinned sidecar OCI image ref (digest preferred) running the Scout egress/auth/talkback proxy. */
  image: string;
  /** External Docker network attached to the sidecar's outbound interface (default: "bridge"). */
  outboundNetwork?: string;
  /** Listening port on the per-lease --internal network (default: 18080). */
  listenPort?: number;
  /**
   * Optional custom readiness command executed via `docker exec` inside the
   * sidecar container (for minimal/distroless non-Bun images without an OCI
   * `HEALTHCHECK`). Receives `OPENSCOUT_EGRESS_HEALTH_URL` and
   * `OPENSCOUT_SANDBOX_LEASE_ID` in its environment.
   */
  readyProbeCommand?: readonly string[];
  /**
   * Optional host-side auth/talkback bridge preparer mounted ONLY into the
   * sidecar container. Required before `proxied` credentials or container-
   * reachable `talkback` are advertised as enforced.
   */
  prepareAuthBridge?: (spec: SandboxSpec) => Promise<OciEgressAuthBridge>;
};

export type OciSandboxProviderOptions = {
  /** Container engine CLI binary (default: "docker"). */
  binary?: string;
  /** Default Docker context (e.g. "orbstack", "desktop-linux", "default"). */
  defaultContext?: string;
  /** Optional canonical root directory that `harnessHomeHostDir` must stay inside. */
  allowedHarnessHomeRoot?: string;
  /** Optional egress/auth sidecar configuration enabling enforced `egress_allowlist` and `proxied` modes. */
  egressSidecar?: OciEgressSidecarConfig;
  /** Host platform override for deterministic tests. */
  hostPlatform?: NodeJS.Platform;
  /** Host arch override for deterministic tests. */
  hostArch?: string;
  /** Injectable command runner for tests. */
  runCommand?: OciCommandRunner;
  /** Maximum time to wait for sidecar readiness after `start` (default: 10000ms). */
  sidecarReadyTimeoutMs?: number;
  /** Poll interval while waiting for sidecar readiness (default: 100ms). */
  sidecarReadyPollMs?: number;
  /** Optional clock override for deterministic readiness deadline tests. */
  now?: () => number;
  /** Optional sleep override for deterministic readiness deadline tests. */
  sleep?: (ms: number) => Promise<void>;
};

export async function copyContainerFile(
  provider: Pick<SandboxProvider, "exec">,
  handle: SandboxHandle,
  input: { from: string; toHostPath: string; maxBytes: number; signal?: AbortSignal },
): Promise<SandboxCopyReceipt> {
  if (input.signal?.aborted) {
    return { ok: false, bytes: 0, path: input.toHostPath, error: "copyOut aborted" };
  }
  const proc = await provider.exec(handle, {
    command: [
      "sh",
      "-c",
      'test -f "$1" && test ! -L "$1" && exec cat -- "$1"',
      "--",
      input.from,
    ],
    stdin: "ignore",
  });
  return streamCopyOutProcess(proc, input.toHostPath, input.maxBytes, 60_000, input.signal);
}

export async function runContainerCommand(binary: string, args: readonly string[], options?: { timeoutMs?: number; maxStderrBytes?: number }) {
  try {
    const result = await execSystemFile(binary, args, {
      timeoutMs: options?.timeoutMs ?? 30_000,
      maxStderrBytes: options?.maxStderrBytes,
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; exitCode?: number; message?: string };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? String(error),
      exitCode: typeof err.exitCode === "number" ? err.exitCode : 1,
    };
  }
}

export function sanitizeContainerToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "lease";
}

function parseLabelString(raw: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    labels[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return labels;
}

export function isEngineNotFoundError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("no such container")
    || lower.includes("no such object")
    || lower.includes("no such network")
    || lower.includes("not found")
  );
}

/**
 * Validate a host path before passing it into `--mount` or `--volume`.
 * Refuses mount delimiters, symlinks, non-directories, and paths outside
 * `allowedRoot` when a runtime-owned root is configured.
 */
export async function validateHarnessHomeHostDir(
  dirPath: string,
  allowedRoot?: string,
): Promise<string> {
  if (!dirPath || !isAbsolute(dirPath) || /[,:\0\r\n]/.test(dirPath)) {
    throw new Error(`Invalid harnessHomeHostDir path: ${dirPath}`);
  }
  const resolved = resolve(dirPath);
  const st = await lstat(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`harnessHomeHostDir must be an existing regular directory (no symlinks): ${dirPath}`);
  }
  const canonical = await realpath(resolved);
  if (/[,:\0\r\n]/.test(canonical)) {
    throw new Error(`Canonical harnessHomeHostDir contains unsafe mount delimiters: ${canonical}`);
  }
  if (allowedRoot) {
    const canonicalRoot = await realpath(resolve(allowedRoot));
    const rel = relative(canonicalRoot, canonical);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
      throw new Error(`harnessHomeHostDir must reside inside runtime root ${canonicalRoot}: ${canonical}`);
    }
  }
  return canonical;
}

/**
 * Stream a regular file out of a sandbox process directly into an exclusively
 * created private host file (`0600`, `O_NOFOLLOW`), aborting and killing the
 * sandbox process immediately on the first byte beyond `maxBytes` or timeout.
 */
export async function streamCopyOutProcess(
  proc: SandboxProcess,
  toHostPath: string,
  maxBytes: number,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<SandboxCopyReceipt> {
  if (signal?.aborted) {
    proc.kill("SIGKILL");
    return { ok: false, bytes: 0, path: toHostPath, error: "copyOut aborted" };
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    proc.kill("SIGKILL");
    return { ok: false, bytes: 0, path: toHostPath, error: `Invalid maxBytes: ${maxBytes}` };
  }

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  let total = 0;
  let overflow = false;
  let timedOut = false;
  let aborted = false;
  let writeError: Error | null = null;
  let writeChain = Promise.resolve();
  const stderrChunks: Buffer[] = [];

  try {
    fh = await open(
      toHostPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    proc.kill("SIGKILL");
    return {
      ok: false,
      bytes: 0,
      path: toHostPath,
      error: `Failed to create private copyOut target: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    proc.kill("SIGKILL");
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  proc.stderr?.on("data", (chunk) => {
    if (stderrChunks.length < 16) {
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
    }
  });

  proc.stdout?.on("data", (chunk) => {
    if (overflow || timedOut || aborted || writeError) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      overflow = true;
      proc.kill("SIGKILL");
      return;
    }
    const handle = fh;
    writeChain = writeChain.then(async () => {
      if (!handle || overflow || timedOut || aborted || writeError) return;
      try {
        await handle.write(buf);
      } catch (err) {
        writeError = err instanceof Error ? err : new Error(String(err));
        proc.kill("SIGKILL");
      }
    });
  });

  const code = await proc.exitCode.catch(() => 1);
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  await writeChain;
  await fh.close().catch(() => undefined);

  if (aborted) {
    await unlink(toHostPath).catch(() => undefined);
    return { ok: false, bytes: total, path: toHostPath, error: "copyOut aborted" };
  }

  if (timedOut) {
    await unlink(toHostPath).catch(() => undefined);
    return { ok: false, bytes: total, path: toHostPath, error: `copyOut timed out after ${timeoutMs}ms` };
  }
  if (overflow) {
    await unlink(toHostPath).catch(() => undefined);
    return {
      ok: false,
      bytes: total,
      path: toHostPath,
      error: `Copied artifact exceeds maxBytes (${total} > ${maxBytes})`,
    };
  }
  const finalWriteError = writeError as Error | null;
  if (finalWriteError) {
    await unlink(toHostPath).catch(() => undefined);
    return { ok: false, bytes: total, path: toHostPath, error: finalWriteError.message };
  }
  if (code !== 0) {
    await unlink(toHostPath).catch(() => undefined);
    const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
    return {
      ok: false,
      bytes: 0,
      path: toHostPath,
      error: stderrText || `copyOut exited with code ${code}`,
    };
  }
  return { ok: true, bytes: total, path: toHostPath };
}

const DEFAULT_EGRESS_SIDECAR_PORT = 18080;
const EGRESS_SIDECAR_ALIAS = "scout-egress";

type NormalizedOciEgressSidecarConfig = {
  image: string;
  outboundNetwork: string;
  listenPort: number;
  readyProbeCommand?: string[];
  prepareAuthBridge?: OciEgressSidecarConfig["prepareAuthBridge"];
};

export function validateOciEgressSidecarImageRef(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const image = raw.trim();
  if (
    !image
    || image.length > 256
    || image.startsWith("-")
    || /[\s\0\r\n,]/.test(image)
    || !/^[a-zA-Z0-9][a-zA-Z0-9._/@:+-]*$/.test(image)
  ) {
    return undefined;
  }
  return image;
}

function validateOciEgressSidecarConfig(raw: OciEgressSidecarConfig): NormalizedOciEgressSidecarConfig {
  const image = validateOciEgressSidecarImageRef(raw.image);
  if (!image) {
    throw new Error(`Invalid OCI egress sidecar image ref: ${String(raw.image)}`);
  }
  const outboundNetwork = (raw.outboundNetwork ?? "bridge").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(outboundNetwork)) {
    throw new Error(`Invalid OCI egress sidecar outboundNetwork: ${outboundNetwork}`);
  }
  const listenPort = raw.listenPort ?? DEFAULT_EGRESS_SIDECAR_PORT;
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    throw new Error(`Invalid OCI egress sidecar listenPort: ${String(raw.listenPort)}`);
  }
  let readyProbeCommand: string[] | undefined;
  if (raw.readyProbeCommand !== undefined) {
    if (
      !Array.isArray(raw.readyProbeCommand)
      || raw.readyProbeCommand.length === 0
      || !raw.readyProbeCommand.every((arg) => typeof arg === "string" && arg.length > 0 && !arg.includes("\0"))
      || raw.readyProbeCommand[0].startsWith("-")
    ) {
      throw new Error("Invalid OCI egress sidecar readyProbeCommand: expected non-empty string array.");
    }
    readyProbeCommand = [...raw.readyProbeCommand];
  }
  return {
    image,
    outboundNetwork,
    listenPort,
    ...(readyProbeCommand ? { readyProbeCommand } : {}),
    ...(raw.prepareAuthBridge ? { prepareAuthBridge: raw.prepareAuthBridge } : {}),
  };
}

async function validateSidecarBridgeSocketPath(
  socketPath: string,
  canonicalHarnessHome?: string,
): Promise<string> {
  if (!socketPath || !isAbsolute(socketPath) || /[,:\0\r\n]/.test(socketPath)) {
    throw new Error(`Invalid sidecar bridge socket path: ${socketPath}`);
  }
  const resolved = resolve(socketPath);
  const st = await lstat(resolved);
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`Sidecar bridge path must be an existing Unix socket (no symlinks): ${socketPath}`);
  }
  const parentDir = dirname(resolved);
  const parentSt = await lstat(parentDir);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new Error(`Sidecar bridge parent directory must be a regular directory (no symlinks): ${parentDir}`);
  }
  if (process.platform !== "win32") {
    const expectedUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new Error(`Sidecar bridge socket must be owned by current user: ${socketPath}`);
    }
    if ((st.mode & 0o777) !== 0o600) {
      throw new Error(`Sidecar bridge socket must have exact 0600 permissions: ${socketPath}`);
    }
    if (expectedUid !== undefined && parentSt.uid !== expectedUid) {
      throw new Error(`Sidecar bridge parent directory must be owned by current user: ${parentDir}`);
    }
    if ((parentSt.mode & 0o777) !== 0o700) {
      throw new Error(`Sidecar bridge parent directory must have exact 0700 permissions: ${parentDir}`);
    }
  }
  const canonicalParent = await realpath(parentDir);
  const canonicalSocket = join(canonicalParent, basename(resolved));
  if (/[,:\0\r\n]/.test(canonicalSocket)) {
    throw new Error(`Canonical sidecar bridge socket path contains unsafe delimiters: ${canonicalSocket}`);
  }
  if (canonicalHarnessHome) {
    const rel = relative(canonicalHarnessHome, canonicalSocket);
    if (rel === "" || (!rel.startsWith("../") && rel !== ".." && !isAbsolute(rel))) {
      throw new Error(`Sidecar bridge socket must not reside inside harnessHomeHostDir (${canonicalHarnessHome}): ${canonicalSocket}`);
    }
  }
  return canonicalSocket;
}

export class OciSandboxProvider implements SandboxProvider {
  readonly id = "oci" as const;
  private readonly binary: string;
  private readonly defaultContext?: string;
  private readonly allowedHarnessHomeRoot?: string;
  private readonly egressSidecar?: NormalizedOciEgressSidecarConfig;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly hostArch: string;
  private readonly run: OciCommandRunner;
  private readonly sidecarReadyTimeoutMs: number;
  private readonly sidecarReadyPollMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly authBridgeCleanups = new Map<string, () => Promise<void>>();

  constructor(options: OciSandboxProviderOptions = {}) {
    this.binary = options.binary ?? "docker";
    this.defaultContext = options.defaultContext;
    this.allowedHarnessHomeRoot = options.allowedHarnessHomeRoot;
    this.egressSidecar = options.egressSidecar ? validateOciEgressSidecarConfig(options.egressSidecar) : undefined;
    this.hostPlatform = options.hostPlatform ?? process.platform;
    this.hostArch = options.hostArch ?? process.arch;
    this.run = options.runCommand ?? runContainerCommand;
    this.sidecarReadyTimeoutMs = options.sidecarReadyTimeoutMs ?? 10_000;
    this.sidecarReadyPollMs = options.sidecarReadyPollMs ?? 100;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private withContext(args: string[], context?: string): string[] {
    const effective = context ?? this.defaultContext;
    return effective ? ["--context", effective, ...args] : args;
  }

  /**
   * Determine the container `--user` UID:GID for a host-owned `0600` bridge
   * socket on Linux engines:
   * - Rootless Docker maps the host user UID to container UID 0 (`0:0`), while
   *   `--cap-drop ALL` and `no-new-privileges:true` keep the container unprivileged.
   * - Standard rootful Linux Docker preserves host UIDs directly (`uid:gid`).
   * - Rootful `userns-remap` remaps UIDs in a daemon-specific subuid range, so
   *   we fail closed rather than mis-mapping the `0600` bridge socket.
   */
  private async resolveLinuxBridgeSocketUser(context: string): Promise<string> {
    const infoRes = await this.run(
      this.binary,
      this.withContext(["info", "--format", "{{json .SecurityOptions}}"], context),
      { timeoutMs: 5_000 },
    );
    if (infoRes.exitCode !== 0) {
      throw new Error(
        `Failed to inspect Linux OCI security options for bridge socket UID mapping: ${infoRes.stderr.trim() || `exit ${infoRes.exitCode}`}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(infoRes.stdout.trim() || "[]");
    } catch (error) {
      throw new Error(
        `Malformed OCI SecurityOptions JSON while resolving bridge socket UID mapping: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (parsed !== null && !Array.isArray(parsed)) {
      throw new Error("Unexpected non-array OCI SecurityOptions response.");
    }
    const entries = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase())
      : [];
    const isRootless = entries.some((item) => item.includes("name=rootless") || item === "rootless");
    if (isRootless) {
      return "0:0";
    }
    const hasUsernsRemap = entries.some((item) => item.includes("name=userns") || item === "userns");
    if (hasUsernsRemap) {
      throw new Error(
        "Linux OCI engine uses userns-remap; host 0600 sidecar bridge socket UID mapping is unsupported.",
      );
    }
    if (typeof process.getuid !== "function" || typeof process.getgid !== "function") {
      throw new Error("Unable to determine host UID/GID for Linux sidecar bridge socket.");
    }
    return `${process.getuid()}:${process.getgid()}`;
  }

  /**
   * Wait for the detached egress sidecar container to become ready on its
   * lease-facing alias (`http://scout-egress:<port>/health`), detecting early
   * exit immediately via `inspect` and reading `logs` strictly as best-effort
   * diagnostics (so readiness succeeds even with Docker's `none` log driver).
   *
   * Readiness signals supported (in order):
   * 1. Native OCI `HEALTHCHECK` status (`healthy` / `unhealthy`) for distroless images.
   * 2. Explicit `egressSidecar.readyProbeCommand` if configured.
   * 3. Portable `sh` probe supporting `bun`, `node`, `curl`, or `wget`.
   */
  private async waitForSidecarReady(
    sidecarResourceId: string,
    leaseId: string,
    listenPort: number,
    context: string,
  ): Promise<void> {
    const startedAt = this.now();
    let deadline = startedAt + this.sidecarReadyTimeoutMs;
    const healthUrl = `http://${EGRESS_SIDECAR_ALIAS}:${listenPort}/health`;
    // Default Docker HEALTHCHECK interval is 30s when unspecified (Interval == 0).
    const DEFAULT_DOCKER_HEALTH_INTERVAL_MS = 30_000;
    const MAX_NATIVE_HEALTH_DEADLINE_MS = 60_000;

    // Fetch raw `/health` response body + HTTP status using whichever runtime or
    // HTTP client is available; exact HTTP 200 and strict top-level JSON
    // validation run on the host below (zero temp files, read-only safe).
    const STATUS_MARKER = "__SCOUT_HTTP_STATUS__:";
    const WGET_MARKER = "\n__SCOUT_HTTP_PROBE__:wget";
    const portableHealthProbe = [
      'url="$1"',
      "if command -v bun >/dev/null 2>&1; then",
      `  exec bun -e 'const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }); process.stdout.write((await r.text()) + "\\n${STATUS_MARKER}" + r.status);' "$url"`,
      "elif command -v node >/dev/null 2>&1; then",
      `  exec node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then(async (r) => { process.stdout.write((await r.text()) + "\\n${STATUS_MARKER}" + r.status); }).catch(() => process.exit(1));' "$url"`,
      "elif command -v curl >/dev/null 2>&1; then",
      `  exec curl -sS --max-time 2 -w '\\n${STATUS_MARKER}%{http_code}' "$url"`,
      "elif command -v wget >/dev/null 2>&1; then",
      '  wget -S -T 2 -O - "$url" || exit 1',
      "  printf '\\n__SCOUT_HTTP_PROBE__:wget'",
      "else",
      "  exit 127",
      "fi",
    ].join("\n");

    const parseHealthProbeResponse = (stdout: string, stderr: string): { ok: boolean; reason?: string } => {
      let status: number | undefined;
      let bodyText: string;
      if (stdout.endsWith(WGET_MARKER)) {
        bodyText = stdout.slice(0, -WGET_MARKER.length);
        // Match only line-anchored HTTP status lines from `wget -S` stderr so
        // ordinary response header values mentioning `HTTP/1.1 200` cannot spoof status.
        for (const line of stderr.split(/\r?\n/)) {
          const match = /^\s*HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+.*)?$/i.exec(line);
          if (match) {
            status = Number.parseInt(match[1], 10);
          }
        }
      } else {
        const markerMatch = /\n__SCOUT_HTTP_STATUS__:(\d{3})$/.exec(stdout);
        if (!markerMatch) {
          return { ok: false, reason: "sidecar /health probe output missing status marker" };
        }
        status = Number.parseInt(markerMatch[1], 10);
        bodyText = stdout.slice(0, markerMatch.index);
      }
      if (status !== 200) {
        return {
          ok: false,
          reason: `sidecar /health returned HTTP ${status ?? "unknown"} (expected 200)`,
        };
      }
      try {
        const parsed = JSON.parse(bodyText.trim()) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, reason: "sidecar /health body was not a JSON object" };
        }
        const rec = parsed as Record<string, unknown>;
        if (rec.ok === true && rec.leaseId === leaseId) {
          return { ok: true };
        }
        return { ok: false, reason: "sidecar /health response did not match expected leaseId and ok=true" };
      } catch {
        return { ok: false, reason: "sidecar /health body was malformed JSON" };
      }
    };

    const parseHealthcheckScheduleMs = (healthcheckJson: string): number => {
      try {
        const parsed = JSON.parse(healthcheckJson.trim() || "null") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return DEFAULT_DOCKER_HEALTH_INTERVAL_MS;
        }
        const rec = parsed as Record<string, unknown>;
        const toMs = (ns: unknown): number | undefined =>
          typeof ns === "number" && Number.isFinite(ns) && ns > 0 ? Math.ceil(ns / 1_000_000) : undefined;
        const intervalMs = toMs(rec.Interval) ?? DEFAULT_DOCKER_HEALTH_INTERVAL_MS;
        const startPeriodMs = toMs(rec.StartPeriod) ?? 0;
        const startIntervalMs = startPeriodMs > 0 ? toMs(rec.StartInterval) : undefined;
        return startIntervalMs ?? intervalMs;
      } catch {
        return DEFAULT_DOCKER_HEALTH_INTERVAL_MS;
      }
    };

    const readBestEffortDiagnostic = async (): Promise<string> => {
      const logsRes = await this.run(
        this.binary,
        this.withContext(["logs", "--tail", "20", sidecarResourceId], context),
        { timeoutMs: 3_000 },
      ).catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
      const combined = `${logsRes.stdout}\n${logsRes.stderr}`;
      const lines = combined
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (line.startsWith("{") && line.endsWith("}")) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (typeof parsed.message === "string" && parsed.message.trim()) {
              return parsed.message.trim();
            }
          } catch {
            // Fall through to raw text.
          }
        }
      }
      return lines.slice(-3).join(" | ") || "no sidecar diagnostic output";
    };

    const customProbe = this.egressSidecar?.readyProbeCommand;
    let lastProbeError = "sidecar /health did not respond before deadline";
    while (true) {
      const inspectRes = await this.run(
        this.binary,
        this.withContext(
          [
            "inspect",
            "--format",
            "{{.State.Running}}|{{.State.ExitCode}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{json .Config.Healthcheck}}",
            sidecarResourceId,
          ],
          context,
        ),
        { timeoutMs: 5_000 },
      );
      if (inspectRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect OCI egress sidecar ${sidecarResourceId} readiness: ${inspectRes.stderr.trim() || `exit ${inspectRes.exitCode}`}`,
        );
      }

      const rawParts = inspectRes.stdout.trim().split("|");
      const [runningRaw, exitCodeRaw, statusRaw, healthRaw] = rawParts;
      const healthcheckJson = rawParts.slice(4).join("|");
      const running = runningRaw?.trim().toLowerCase() === "true";
      const status = statusRaw?.trim().toLowerCase() ?? "";
      const healthStatus = healthRaw?.trim().toLowerCase() ?? "";

      if (!running || status === "exited" || status === "dead") {
        const diag = await readBestEffortDiagnostic();
        throw new Error(
          `OCI egress sidecar ${sidecarResourceId} exited before listening (status=${status || "stopped"}, exitCode=${exitCodeRaw?.trim() || "unknown"}): ${diag}`,
        );
      }

      if (healthStatus === "healthy") {
        return;
      }
      if (healthStatus === "unhealthy") {
        const diag = await readBestEffortDiagnostic();
        throw new Error(`OCI egress sidecar ${sidecarResourceId} reported unhealthy: ${diag}`);
      }

      // When an OCI image defines a HEALTHCHECK that is still `starting` and no
      // custom probe is specified, wait for the image's own check schedule (using
      // JSON numeric nanosecond durations; defaults to 30s when Interval is 0)
      // rather than timing out at 10s.
      if (healthStatus === "starting" && !customProbe) {
        const firstCheckMs = parseHealthcheckScheduleMs(healthcheckJson);
        const nativeBudgetMs = Math.min(
          MAX_NATIVE_HEALTH_DEADLINE_MS,
          Math.max(this.sidecarReadyTimeoutMs, firstCheckMs + 5_000),
        );
        deadline = Math.max(deadline, startedAt + nativeBudgetMs);
        lastProbeError = "OCI image HEALTHCHECK still starting";
      } else {
        const probeArgs = customProbe
          ? [
              "exec",
              "--env",
              `OPENSCOUT_EGRESS_HEALTH_URL=${healthUrl}`,
              "--env",
              `OPENSCOUT_SANDBOX_LEASE_ID=${leaseId}`,
              sidecarResourceId,
              ...customProbe,
            ]
          : ["exec", sidecarResourceId, "sh", "-c", portableHealthProbe, "--", healthUrl];
        const probeRes = await this.run(
          this.binary,
          this.withContext(probeArgs, context),
          { timeoutMs: Math.min(3_000, Math.max(500, deadline - this.now())) },
        );
        if (probeRes.exitCode === 0) {
          if (customProbe) {
            return;
          }
          const check = parseHealthProbeResponse(probeRes.stdout, probeRes.stderr);
          if (check.ok) {
            return;
          }
          lastProbeError = check.reason ?? "sidecar /health validation failed";
        } else if (probeRes.stderr.trim()) {
          lastProbeError = probeRes.stderr.trim();
        }
      }

      const remaining = deadline - this.now();
      if (remaining <= 0) {
        const diag = await readBestEffortDiagnostic();
        throw new Error(
          `OCI egress sidecar ${sidecarResourceId} failed health probe at ${healthUrl} within ${deadline - startedAt}ms (${lastProbeError}; logs: ${diag})`,
        );
      }
      await this.sleep(Math.min(this.sidecarReadyPollMs, remaining));
    }
  }

  async health(context?: string): Promise<SandboxProviderHealth> {
    const checkedAt = Date.now();
    const versionRes = await this.run(
      this.binary,
      this.withContext(["version", "--format", "{{.Server.Version}}|{{.Client.Context}}"], context),
      { timeoutMs: 5_000 },
    );
    if (versionRes.exitCode !== 0) {
      const ctxLabel = context ?? this.defaultContext ?? "default";
      const detail = versionRes.stderr.trim() || `${this.binary} context '${ctxLabel}' not running`;
      return {
        id: "oci",
        available: false,
        reason: detail,
        checkedAt,
      };
    }

    const [serverVersionRaw, activeContextRaw] = versionRes.stdout.trim().split("|");
    const serverVersion = serverVersionRaw?.trim();
    if (!serverVersion) {
      return {
        id: "oci",
        available: false,
        reason: `${this.binary} daemon is not reachable`,
        checkedAt,
      };
    }

    const resolvedContext = activeContextRaw?.trim() || context?.trim() || this.defaultContext?.trim() || undefined;
    return {
      id: "oci",
      available: true,
      engine: {
        name: this.binary,
        version: serverVersion,
        ...(resolvedContext ? { context: resolvedContext } : {}),
      },
      checkedAt,
    };
  }

  async describe(spec: SandboxSpec): Promise<SandboxCapabilities> {
    const networkMode: SandboxNetwork = spec.config.network ?? "none";
    const isNetworkNone = networkMode === "none";
    const credentialMode: SandboxCredentialMode = spec.config.credentialMode ?? "sandbox_signin";
    const sharedKernel = this.hostPlatform === "linux";
    const platform = this.hostArch === "arm64" ? "linux/arm64" : "linux/amd64";
    const hostPathsVisible: string[] = [];
    if (spec.harnessHomeHostDir) {
      hostPathsVisible.push(spec.harnessHomeHostDir);
    }

    const hasSidecar = Boolean(this.egressSidecar);
    const hasAuthBridge = Boolean(this.egressSidecar?.prepareAuthBridge);
    const hasProxiedRoutes = (spec.config.proxiedRoutes?.length ?? 0) > 0;
    const isNetworkIsolated = isNetworkNone || (networkMode === "egress_allowlist" && hasSidecar);

    const networkEnforcement = isNetworkNone
      ? {
          level: "container" as const,
          trust: "enforced" as const,
          reason: "Container runs with --network none.",
        }
      : networkMode === "egress_allowlist"
        ? hasSidecar
          ? {
              level: "container" as const,
              trust: "enforced" as const,
              reason: "Container runs on a per-lease --internal network behind a Scout egress sidecar enforcing the domain allowlist.",
            }
          : {
              level: "advisory" as const,
              trust: "declared" as const,
              reason: "Egress allowlisting requires a provisioned egress sidecar.",
            }
        : {
            level: "container" as const,
            trust: "enforced" as const,
            reason: "Container uses default bridge network (host loopback/LAN may be reachable).",
          };

    const credentialEnforcement = credentialMode === "proxied"
      ? hasSidecar && hasAuthBridge && hasProxiedRoutes && networkMode === "egress_allowlist"
        ? {
            level: "container" as const,
            trust: "enforced" as const,
            reason: "Host/sidecar auth proxy injects credentials outside the harness container on an isolated --internal network.",
          }
        : {
            level: "advisory" as const,
            trust: "declared" as const,
            reason: "Proxied credentials require a provisioned egress sidecar with an auth bridge, proxiedRoutes, and network='egress_allowlist'.",
          }
      : {
          level: "container" as const,
          trust: "enforced" as const,
          reason:
            credentialMode === "sandbox_signin"
              ? "Separate login stored on a dedicated sandbox profile volume."
              : credentialMode === "injected_bearer"
                ? "Explicitly consented bearer token injected into sandbox environment."
                : "No host credentials mounted.",
        };

    return {
      boundary: {
        value: "container",
        enforcement: {
          level: "container",
          trust: "enforced",
          reason: sharedKernel
            ? "OCI container namespace/cgroup isolation sharing host Linux kernel."
            : "OCI container running inside a dedicated Linux VM on macOS.",
        },
      },
      sharedKernelWithHost: sharedKernel,
      filesystem: {
        value: "copy_in",
        hostPathsVisible,
        enforcement: {
          level: "container",
          trust: "enforced",
          reason: "Repository seeded via copy_in into isolated container filesystem.",
        },
      },
      network: {
        value: networkMode,
        hostLoopbackReachable: !isNetworkIsolated,
        lanReachable: !isNetworkIsolated,
        tailnetReachable: !isNetworkIsolated,
        ...(networkMode === "egress_allowlist" ? { egressAllow: [...(spec.config.egress ?? [])] } : {}),
        enforcement: networkEnforcement,
      },
      credentials: {
        value: [credentialMode],
        exposures: [...(spec.exposures ?? [])],
        enforcement: credentialEnforcement,
      },
      gui: "none",
      persistence: spec.config.profileVolume ? "profile_volume" : "ephemeral",
      platforms: [platform],
      ports: true,
      snapshots: false,
      startup: "seconds",
    };
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const validated = validateSandboxProfileConfig(spec.config);
    if (!validated.ok) {
      throw new Error(`Invalid OCI sandbox profile '${spec.profile}': ${validated.error}`);
    }
    const imageRef = spec.config.image?.trim();
    if (!imageRef) {
      throw new Error(`Sandbox profile '${spec.profile}' requires an OCI image ref.`);
    }
    const networkMode: SandboxNetwork = spec.config.network ?? "none";
    const credentialMode: SandboxCredentialMode = spec.config.credentialMode ?? "sandbox_signin";
    const needsSidecar = networkMode === "egress_allowlist";
    const proxiedRoutes = spec.config.proxiedRoutes ?? [];
    if (proxiedRoutes.length > 0 && (credentialMode !== "proxied" || networkMode !== "egress_allowlist")) {
      throw new Error(
        `Sandbox profile '${spec.profile}' defines proxiedRoutes without credentialMode='proxied' and network='egress_allowlist'.`,
      );
    }
    if (credentialMode === "proxied" && (networkMode !== "egress_allowlist" || proxiedRoutes.length === 0)) {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests credentialMode 'proxied', which requires network='egress_allowlist' and at least one proxiedRoutes entry.`,
      );
    }
    if ((needsSidecar || credentialMode === "proxied") && !this.egressSidecar) {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests ${needsSidecar ? "network 'egress_allowlist'" : "credentialMode 'proxied'"}, which is not provisioned until the egress sidecar is wired.`,
      );
    }
    if (credentialMode === "proxied" && !this.egressSidecar?.prepareAuthBridge) {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests credentialMode 'proxied', which requires a configured sidecar auth bridge and at least one proxiedRoutes entry.`,
      );
    }
    if (needsSidecar && spec.talkbackUrl && !this.egressSidecar?.prepareAuthBridge) {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests talk-back on an allowlisted internal network without a configured sidecar auth bridge.`,
      );
    }

    let context = spec.config.context?.trim() || this.defaultContext?.trim();
    if (!context) {
      const health = await this.health();
      if (!health.available || !health.engine?.context?.trim()) {
        throw new Error(
          `OCI sandbox creation requires a resolvable engine context (${health.reason ?? "engine unavailable"}).`,
        );
      }
      context = health.engine.context.trim();
    }
    const declared = await this.describe(spec);
    const leaseToken = sanitizeContainerToken(spec.leaseId);
    const containerName = `scout-sbx-${leaseToken}-g${spec.generation}`;

    let canonicalHarnessHome: string | undefined;
    if (spec.harnessHomeHostDir) {
      canonicalHarnessHome = await validateHarnessHomeHostDir(
        spec.harnessHomeHostDir,
        this.allowedHarnessHomeRoot,
      );
    }

    let networkId: string | undefined;
    let sidecarResourceId: string | undefined;
    let egressProxyUrl: string | undefined;
    let sidecarEnv: Record<string, string> | undefined;
    let harnessResourceId: string | undefined;
    let authBridge: OciEgressAuthBridge | undefined;

    const rollbackCreated = async (): Promise<string[]> => {
      const cleanupErrors: string[] = [];
      if (harnessResourceId) {
        const res = await this.run(this.binary, this.withContext(["rm", "-f", harnessResourceId], context)).catch((err) => ({
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        }));
        if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
          cleanupErrors.push(`rm harness ${harnessResourceId}: ${res.stderr.trim()}`);
        }
      }
      if (sidecarResourceId) {
        const res = await this.run(this.binary, this.withContext(["rm", "-f", sidecarResourceId], context)).catch((err) => ({
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        }));
        if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
          cleanupErrors.push(`rm sidecar ${sidecarResourceId}: ${res.stderr.trim()}`);
        }
      }
      if (networkId) {
        const res = await this.run(this.binary, this.withContext(["network", "rm", networkId], context)).catch((err) => ({
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        }));
        if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
          cleanupErrors.push(`network rm ${networkId}: ${res.stderr.trim()}`);
        }
      }
      if (authBridge?.cleanup) {
        try {
          await authBridge.cleanup();
        } catch (err) {
          cleanupErrors.push(`auth bridge cleanup: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return cleanupErrors;
    };

    try {
      if (needsSidecar && this.egressSidecar) {
        const wantsBridge = credentialMode === "proxied" || Boolean(spec.talkbackUrl);
        let validatedBridgeSocket: string | undefined;
        if (wantsBridge && this.egressSidecar.prepareAuthBridge) {
          authBridge = await this.egressSidecar.prepareAuthBridge(spec);
          if (!authBridge || typeof authBridge.cleanup !== "function") {
            throw new Error(
              `OCI egress sidecar prepareAuthBridge for lease '${spec.leaseId}' must return a revocation cleanup callback.`,
            );
          }
          validatedBridgeSocket = await validateSidecarBridgeSocketPath(authBridge.hostSocketPath, canonicalHarnessHome);
        }

        const networkName = `scout-net-${leaseToken}-g${spec.generation}`;
        const netRes = await this.run(
          this.binary,
          this.withContext([
            "network",
            "create",
            "--internal",
            "--label",
            `${SANDBOX_LABEL_KEYS.lease}=${spec.leaseId}`,
            "--label",
            `${SANDBOX_LABEL_KEYS.node}=${spec.ownerNodeId}`,
            "--label",
            `${SANDBOX_LABEL_KEYS.generation}=${spec.generation}`,
            "--label",
            `${SANDBOX_LABEL_KEYS.profile}=${spec.profile}`,
            networkName,
          ], context),
        );
        if (netRes.exitCode !== 0 || !netRes.stdout.trim()) {
          throw new Error(
            `Failed to create internal OCI network ${networkName}: ${netRes.stderr.trim() || `exit ${netRes.exitCode}`}`,
          );
        }
        networkId = netRes.stdout.trim();

        const sidecarName = `scout-sbx-${leaseToken}-g${spec.generation}-sidecar`;
        const sidecarCreateArgs: string[] = [
          "create",
          "--name",
          sidecarName,
          "--init",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges:true",
          "--label",
          `${SANDBOX_LABEL_KEYS.lease}=${spec.leaseId}`,
          "--label",
          `${SANDBOX_LABEL_KEYS.node}=${spec.ownerNodeId}`,
          "--label",
          `${SANDBOX_LABEL_KEYS.generation}=${spec.generation}`,
          "--label",
          `${SANDBOX_LABEL_KEYS.profile}=${spec.profile}`,
          "--label",
          `${SANDBOX_LABEL_KEYS.role}=sidecar`,
          "--network",
          networkId,
          "--network-alias",
          EGRESS_SIDECAR_ALIAS,
          "--env",
          `OPENSCOUT_SANDBOX_LEASE_ID=${spec.leaseId}`,
          "--env",
          `OPENSCOUT_EGRESS_PORT=${this.egressSidecar.listenPort}`,
          "--env",
          `OPENSCOUT_EGRESS_ALLOW=${(spec.config.egress ?? []).join(",")}`,
        ];
        if (validatedBridgeSocket) {
          if (this.hostPlatform === "linux") {
            const bridgeUser = await this.resolveLinuxBridgeSocketUser(context);
            sidecarCreateArgs.push("--user", bridgeUser);
          }
          sidecarCreateArgs.push(
            "--mount",
            `type=bind,source=${validatedBridgeSocket},target=/run/scout-sidecar/bridge.sock`,
            "--env",
            "OPENSCOUT_SIDECAR_BRIDGE_SOCKET=/run/scout-sidecar/bridge.sock",
            "--env",
            `OPENSCOUT_PROXIED_ROUTE_IDS=${proxiedRoutes.map((r) => r.id).join(",")}`,
          );
        } else {
          // Standalone allowlist-only sidecar attaches to both the per-lease internal
          // network and the outbound network, so pin ingress strictly to the lease
          // network alias IP rather than listening on the shared outbound bridge.
          sidecarCreateArgs.push("--env", `OPENSCOUT_EGRESS_BIND_ALIAS=${EGRESS_SIDECAR_ALIAS}`);
        }
        sidecarCreateArgs.push(this.egressSidecar.image);
        const sidecarCreateRes = await this.run(this.binary, this.withContext(sidecarCreateArgs, context));
        if (sidecarCreateRes.exitCode !== 0 || !sidecarCreateRes.stdout.trim()) {
          throw new Error(
            `Failed to create OCI egress sidecar ${sidecarName}: ${sidecarCreateRes.stderr.trim() || `exit ${sidecarCreateRes.exitCode}`}`,
          );
        }
        sidecarResourceId = sidecarCreateRes.stdout.trim();

        // In host-bridge mode the Unix socket is the sidecar's sole upstream; NEVER
        // attach the credential-bearing sidecar to the shared outbound network.
        if (!validatedBridgeSocket) {
          const connectRes = await this.run(
            this.binary,
            this.withContext(["network", "connect", this.egressSidecar.outboundNetwork, sidecarResourceId], context),
          );
          if (connectRes.exitCode !== 0) {
            throw new Error(
              `Failed to connect OCI egress sidecar ${sidecarResourceId} to ${this.egressSidecar.outboundNetwork}: ${connectRes.stderr.trim()}`,
            );
          }
        }

        const sidecarStartRes = await this.run(this.binary, this.withContext(["start", sidecarResourceId], context));
        if (sidecarStartRes.exitCode !== 0) {
          throw new Error(
            `Failed to start OCI egress sidecar ${sidecarResourceId}: ${sidecarStartRes.stderr.trim()}`,
          );
        }

        await this.waitForSidecarReady(sidecarResourceId, spec.leaseId, this.egressSidecar.listenPort, context);

        egressProxyUrl = `http://${EGRESS_SIDECAR_ALIAS}:${this.egressSidecar.listenPort}`;
        sidecarEnv = {
          HTTP_PROXY: egressProxyUrl,
          HTTPS_PROXY: egressProxyUrl,
          http_proxy: egressProxyUrl,
          https_proxy: egressProxyUrl,
          NO_PROXY: `${EGRESS_SIDECAR_ALIAS},localhost,127.0.0.1`,
          no_proxy: `${EGRESS_SIDECAR_ALIAS},localhost,127.0.0.1`,
        };
        if (validatedBridgeSocket) {
          for (const route of proxiedRoutes) {
            if (route.baseUrlEnvVar) {
              sidecarEnv[route.baseUrlEnvVar] = `${egressProxyUrl}/proxy/${route.id}`;
            }
          }
          if (spec.talkbackUrl) {
            sidecarEnv.OPENSCOUT_TALKBACK_URL = `${egressProxyUrl}/talkback`;
          }
        }
      }

      const createArgs: string[] = [
        "create",
        "--name",
        containerName,
        "--init",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--label",
        `${SANDBOX_LABEL_KEYS.lease}=${spec.leaseId}`,
        "--label",
        `${SANDBOX_LABEL_KEYS.node}=${spec.ownerNodeId}`,
        "--label",
        `${SANDBOX_LABEL_KEYS.generation}=${spec.generation}`,
        "--label",
        `${SANDBOX_LABEL_KEYS.profile}=${spec.profile}`,
        "--label",
        `${SANDBOX_LABEL_KEYS.role}=harness`,
        "--workdir",
        "/workspace",
      ];

      if (spec.config.cpus) {
        createArgs.push("--cpus", String(spec.config.cpus));
      }
      if (spec.config.memoryMb) {
        createArgs.push("--memory", `${spec.config.memoryMb}m`);
      }
      if (networkMode === "none") {
        createArgs.push("--network", "none");
      } else if (networkId) {
        createArgs.push("--network", networkId);
      }
      if (spec.config.profileVolume) {
        createArgs.push("--mount", `type=volume,source=${spec.config.profileVolume},target=/scout-profile`);
      }
      if (canonicalHarnessHome) {
        createArgs.push("--mount", `type=bind,source=${canonicalHarnessHome},target=/scout-harness-home`);
      }
      if (sidecarEnv) {
        for (const [k, v] of Object.entries(sidecarEnv)) {
          createArgs.push("--env", `${k}=${v}`);
        }
      } else if (spec.talkbackUrl) {
        createArgs.push("--env", `OPENSCOUT_TALKBACK_URL=${spec.talkbackUrl}`);
      }

      createArgs.push(imageRef, "sleep", "infinity");

      const createRes = await this.run(this.binary, this.withContext(createArgs, context));
      if (createRes.exitCode !== 0) {
        throw new Error(`Failed to create OCI sandbox container ${containerName}: ${createRes.stderr.trim()}`);
      }

      const resourceId = createRes.stdout.trim();
      if (!resourceId) {
        throw new Error(`OCI sandbox container create returned empty container ID for ${containerName}.`);
      }
      harnessResourceId = resourceId;

      const startRes = await this.run(this.binary, this.withContext(["start", resourceId], context));
      if (startRes.exitCode !== 0) {
        throw new Error(`Failed to start OCI sandbox container ${resourceId}: ${startRes.stderr.trim()}`);
      }

      const digestRes = await this.run(
        this.binary,
        this.withContext(["image", "inspect", "--format", "{{index .RepoDigests 0}}", imageRef], context),
      );
      const rawDigest = digestRes.exitCode === 0 ? digestRes.stdout.trim() : "";
      const digest = rawDigest.includes("@sha256:") || rawDigest.startsWith("sha256:")
        ? rawDigest
        : undefined;

      if (authBridge?.cleanup) {
        this.authBridgeCleanups.set(spec.leaseId, authBridge.cleanup);
      }

      return {
        leaseId: spec.leaseId,
        provider: "oci",
        resourceId,
        context,
        ...(networkId ? { networkId } : {}),
        ...(sidecarResourceId ? { sidecarResourceId } : {}),
        ...(egressProxyUrl ? { egressProxyUrl } : {}),
        ...(sidecarEnv ? { sidecarEnv } : {}),
        image: { ref: imageRef, ...(digest ? { digest } : {}) },
        declared,
      };
    } catch (error) {
      const cleanupErrors = await rollbackCreated();
      if (cleanupErrors.length > 0) {
        const primary = error instanceof Error ? error.message : String(error);
        throw new Error(`${primary} (rollback failures: ${cleanupErrors.join("; ")})`);
      }
      throw error;
    }
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    if (input.command.length === 0) {
      throw new Error("OCI sandbox exec requires a non-empty command.");
    }
    if (!handle.resourceId || handle.resourceId.startsWith("-")) {
      throw new Error(`Invalid OCI sandbox resourceId: ${handle.resourceId}`);
    }
    const execArgs = ["exec", "-i"];
    if (input.tty) execArgs.push("-t");
    if (input.cwd) execArgs.push("--workdir", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      execArgs.push("--env", `${key}=${value}`);
    }
    execArgs.push(handle.resourceId, ...input.command);

    return spawnSandboxProcess(this.binary, this.withContext(execArgs, handle.context), {
      stdin: input.stdin,
    });
  }

  async copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void> {
    const proc = await this.exec(handle, {
      command: ["sh", "-c", 'mkdir -p -- "$1" && tar -xf - -C "$1"', "--", input.to],
      stdin: "pipe",
    });
    const tarBytes = await Bun.file(input.tarPath).bytes();
    proc.stdin?.write(tarBytes);
    proc.stdin?.end();
    const code = await proc.exitCode;
    if (code !== 0) {
      throw new Error(`Failed to extract seed tar inside container ${handle.resourceId} (exit ${code}).`);
    }
  }

  async copyOut(
    handle: SandboxHandle,
    input: { from: string; toHostPath: string; maxBytes: number; signal?: AbortSignal },
  ): Promise<SandboxCopyReceipt> {
    return copyContainerFile(this, handle, input);
  }

  private async closeAuthBridge(leaseId: string, errors: string[]): Promise<void> {
    const bridgeCleanup = this.authBridgeCleanups.get(leaseId);
    if (!bridgeCleanup) return;
    try {
      await bridgeCleanup();
      this.authBridgeCleanups.delete(leaseId);
    } catch (err) {
      errors.push(`auth bridge cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async stop(handle: SandboxHandle, _reason: string): Promise<void> {
    const errors: string[] = [];
    // Immediately close and revoke any host-side credential/talkback bridge when
    // the sandbox stops so preserved dirty workspaces never retain active host credentials.
    await this.closeAuthBridge(handle.leaseId, errors);
    const mainRes = await this.run(this.binary, this.withContext(["stop", "-t", "5", handle.resourceId], handle.context));
    if (mainRes.exitCode !== 0 && !isEngineNotFoundError(mainRes.stderr)) {
      errors.push(`stop ${handle.resourceId}: ${mainRes.stderr.trim()}`);
    }
    if (handle.sidecarResourceId) {
      const sidecarRes = await this.run(
        this.binary,
        this.withContext(["stop", "-t", "5", handle.sidecarResourceId], handle.context),
      );
      if (sidecarRes.exitCode !== 0 && !isEngineNotFoundError(sidecarRes.stderr)) {
        errors.push(`stop sidecar ${handle.sidecarResourceId}: ${sidecarRes.stderr.trim()}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(`Failed to stop OCI sandbox: ${errors.join("; ")}`);
    }
  }

  async destroy(handle: SandboxHandle, opts: { keepVolumes: boolean }): Promise<void> {
    const errors: string[] = [];
    await this.closeAuthBridge(handle.leaseId, errors);
    const rmArgs = opts.keepVolumes ? ["rm", "-f", handle.resourceId] : ["rm", "-f", "-v", handle.resourceId];
    const mainRes = await this.run(this.binary, this.withContext(rmArgs, handle.context));
    if (mainRes.exitCode !== 0 && !isEngineNotFoundError(mainRes.stderr)) {
      errors.push(`rm ${handle.resourceId}: ${mainRes.stderr.trim()}`);
    }
    if (handle.sidecarResourceId) {
      const sidecarRes = await this.run(
        this.binary,
        this.withContext(["rm", "-f", handle.sidecarResourceId], handle.context),
      );
      if (sidecarRes.exitCode !== 0 && !isEngineNotFoundError(sidecarRes.stderr)) {
        errors.push(`rm sidecar ${handle.sidecarResourceId}: ${sidecarRes.stderr.trim()}`);
      }
    }
    if (handle.networkId) {
      const netRes = await this.run(
        this.binary,
        this.withContext(["network", "rm", handle.networkId], handle.context),
      );
      if (netRes.exitCode !== 0 && !isEngineNotFoundError(netRes.stderr)) {
        errors.push(`network rm ${handle.networkId}: ${netRes.stderr.trim()}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(`Failed to destroy OCI sandbox: ${errors.join("; ")}`);
    }
  }

  async listNetworks(filter: { ownerNodeId: string; context?: string }): Promise<SandboxNetworkResourceRecord[]> {
    const res = await this.run(
      this.binary,
      this.withContext(
        [
          "network",
          "ls",
          "--no-trunc",
          "--filter",
          `label=${SANDBOX_LABEL_KEYS.node}=${filter.ownerNodeId}`,
          "--format",
          "{{.ID}}\t{{.Labels}}",
        ],
        filter.context,
      ),
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to list OCI sandbox networks: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    if (!res.stdout.trim()) return [];
    const networks: SandboxNetworkResourceRecord[] = [];
    for (const line of res.stdout.trim().split(/\r?\n/)) {
      const [networkId, labelsRaw = ""] = line.split("\t");
      if (!networkId) continue;
      const labels = parseLabelString(labelsRaw);
      const genRaw = labels[SANDBOX_LABEL_KEYS.generation];
      const generation = genRaw && /^\d+$/.test(genRaw) ? Number.parseInt(genRaw, 10) : undefined;
      networks.push({
        provider: "oci",
        networkId: networkId.trim(),
        leaseId: labels[SANDBOX_LABEL_KEYS.lease],
        ownerNodeId: labels[SANDBOX_LABEL_KEYS.node],
        ...(generation !== undefined ? { generation } : {}),
        profile: labels[SANDBOX_LABEL_KEYS.profile],
      });
    }
    if (networks.length > 0) {
      const inspectRes = await this.run(
        this.binary,
        this.withContext(
          ["network", "inspect", "--format", "{{.Id}}\t{{len .Containers}}", ...networks.map((n) => n.networkId)],
          filter.context,
        ),
      );
      if (inspectRes.exitCode === 0 && inspectRes.stdout.trim()) {
        const endpointCountById = new Map<string, number>();
        for (const line of inspectRes.stdout.trim().split(/\r?\n/)) {
          const [id, countRaw] = line.split("\t");
          if (!id || countRaw === undefined || !/^\d+$/.test(countRaw.trim())) continue;
          endpointCountById.set(id.trim(), Number.parseInt(countRaw.trim(), 10));
        }
        for (const net of networks) {
          const count = endpointCountById.get(net.networkId);
          if (count !== undefined) {
            net.attachedEndpoints = count;
          }
        }
      }
    }
    return networks;
  }

  async destroyNetwork(networkId: string, context?: string): Promise<void> {
    if (!networkId || networkId.startsWith("-")) {
      throw new Error(`Invalid OCI sandbox networkId: ${networkId}`);
    }
    const res = await this.run(
      this.binary,
      this.withContext(["network", "rm", networkId], context),
    );
    if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
      throw new Error(`Failed to remove OCI sandbox network ${networkId}: ${res.stderr.trim()}`);
    }
  }

  async list(filter: { ownerNodeId: string; context?: string }): Promise<SandboxResourceRecord[]> {
    const res = await this.run(
      this.binary,
      this.withContext(
        [
          "ps",
          "-a",
          "--no-trunc",
          "--filter",
          `label=${SANDBOX_LABEL_KEYS.node}=${filter.ownerNodeId}`,
          "--format",
          "{{.ID}}\t{{.State}}\t{{.Labels}}",
        ],
        filter.context,
      ),
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to list OCI sandbox containers: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    if (!res.stdout.trim()) return [];
    const records: SandboxResourceRecord[] = [];
    for (const line of res.stdout.trim().split(/\r?\n/)) {
      const [resourceId, state, labelsRaw = ""] = line.split("\t");
      if (!resourceId) continue;
      const labels = parseLabelString(labelsRaw);
      const genRaw = labels[SANDBOX_LABEL_KEYS.generation];
      const generation = genRaw && /^\d+$/.test(genRaw) ? Number.parseInt(genRaw, 10) : undefined;
      records.push({
        provider: "oci",
        resourceId: resourceId.trim(),
        leaseId: labels[SANDBOX_LABEL_KEYS.lease],
        ownerNodeId: labels[SANDBOX_LABEL_KEYS.node],
        ...(generation !== undefined ? { generation } : {}),
        profile: labels[SANDBOX_LABEL_KEYS.profile],
        role: labels[SANDBOX_LABEL_KEYS.role] === "sidecar" ? "sidecar" : "harness",
        running: state?.trim().toLowerCase() === "running",
      });
    }
    return records;
  }
}
