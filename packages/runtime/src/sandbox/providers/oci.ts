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
import { isAbsolute, relative, resolve } from "node:path";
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

export type OciSandboxProviderOptions = {
  /** Container engine CLI binary (default: "docker"). */
  binary?: string;
  /** Default Docker context (e.g. "orbstack", "desktop-linux", "default"). */
  defaultContext?: string;
  /** Optional canonical root directory that `harnessHomeHostDir` must stay inside. */
  allowedHarnessHomeRoot?: string;
  /** Host platform override for deterministic tests. */
  hostPlatform?: NodeJS.Platform;
  /** Host arch override for deterministic tests. */
  hostArch?: string;
  /** Injectable command runner for tests. */
  runCommand?: OciCommandRunner;
};

const defaultRunCommand: OciCommandRunner = async (binary, args, options) => {
  try {
    const result = await execSystemFile(binary, args, {
      timeoutMs: options?.timeoutMs ?? 30_000,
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
};

function sanitizeContainerToken(value: string): string {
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

export class OciSandboxProvider implements SandboxProvider {
  readonly id = "oci" as const;
  private readonly binary: string;
  private readonly defaultContext?: string;
  private readonly allowedHarnessHomeRoot?: string;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly hostArch: string;
  private readonly run: OciCommandRunner;

  constructor(options: OciSandboxProviderOptions = {}) {
    this.binary = options.binary ?? "docker";
    this.defaultContext = options.defaultContext;
    this.allowedHarnessHomeRoot = options.allowedHarnessHomeRoot;
    this.hostPlatform = options.hostPlatform ?? process.platform;
    this.hostArch = options.hostArch ?? process.arch;
    this.run = options.runCommand ?? defaultRunCommand;
  }

  private withContext(args: string[], context?: string): string[] {
    const effective = context ?? this.defaultContext;
    return effective ? ["--context", effective, ...args] : args;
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

    return {
      id: "oci",
      available: true,
      engine: {
        name: this.binary,
        version: serverVersion,
        context: activeContextRaw?.trim() || context || this.defaultContext || "default",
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

    // Until the per-lease egress/auth sidecar is provisioned, only `network: "none"`
    // carries `trust: "enforced"` for network restriction, and `proxied` credentials
    // remain declared/advisory.
    const networkEnforcement = isNetworkNone
      ? {
          level: "container" as const,
          trust: "enforced" as const,
          reason: "Container runs with --network none.",
        }
      : networkMode === "egress_allowlist"
        ? {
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
      ? {
          level: "advisory" as const,
          trust: "declared" as const,
          reason: "Proxied credentials require a provisioned egress sidecar.",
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
        hostLoopbackReachable: !isNetworkNone,
        lanReachable: !isNetworkNone,
        tailnetReachable: !isNetworkNone,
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
    if (networkMode === "egress_allowlist") {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests network 'egress_allowlist', which is not provisioned until the egress sidecar is wired.`,
      );
    }
    const credentialMode: SandboxCredentialMode = spec.config.credentialMode ?? "sandbox_signin";
    if (credentialMode === "proxied") {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests credentialMode 'proxied', which is not provisioned until the egress sidecar is wired.`,
      );
    }

    const context = spec.config.context ?? this.defaultContext;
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
    }
    if (spec.config.profileVolume) {
      createArgs.push("--mount", `type=volume,source=${spec.config.profileVolume},target=/scout-profile`);
    }
    if (canonicalHarnessHome) {
      createArgs.push("--mount", `type=bind,source=${canonicalHarnessHome},target=/scout-harness-home`);
    }
    if (spec.talkbackUrl) {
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
    const startRes = await this.run(this.binary, this.withContext(["start", resourceId], context));
    if (startRes.exitCode !== 0) {
      await this.run(this.binary, this.withContext(["rm", "-f", resourceId], context)).catch(() => undefined);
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

    return {
      leaseId: spec.leaseId,
      provider: "oci",
      resourceId,
      ...(context ? { context } : {}),
      image: { ref: imageRef, ...(digest ? { digest } : {}) },
      declared,
    };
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
    if (input.signal?.aborted) {
      return { ok: false, bytes: 0, path: input.toHostPath, error: "copyOut aborted" };
    }
    const proc = await this.exec(handle, {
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

  async stop(handle: SandboxHandle, _reason: string): Promise<void> {
    const errors: string[] = [];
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
