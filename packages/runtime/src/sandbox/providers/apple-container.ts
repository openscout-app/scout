/**
 * Apple `container` CLI sandbox provider (VM-per-container on macOS).
 *
 * Uses Apple's native `container` tool (e.g. `/opt/homebrew/bin/container`),
 * where every container runs inside its own lightweight Linux microVM
 * (`boundary: "vm"`, `sharedKernelWithHost: false`) with zero Docker daemon
 * requirement.
 *
 * Verified against Apple `container` CLI v0.12.1:
 * - `--network none --no-dns` attaches zero external NICs (`lo` only; host
 *   gateway, LAN, and public internet return `ENETUNREACH`).
 * - `--internal` networks currently create a `vmnet` `hostOnly` bridge with a
 *   host gateway, so `egress_allowlist` and `proxied` credentials remain
 *   fail-closed on `apple-container` until a host-isolated sidecar topology is
 *   verified.
 */

import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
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
  type SandboxWritableStream,
} from "@openscout/protocol";
import { execSystemFile } from "../../system-probes/exec.js";
import {
  isEngineNotFoundError,
  streamCopyOutProcess,
  validateHarnessHomeHostDir,
  type OciCommandRunner,
} from "./oci.js";

/** Apple CoreFoundation ReferenceDate epoch (`2001-01-01T00:00:00Z`) in Unix seconds. */
const APPLE_REFERENCE_DATE_EPOCH_SECONDS = 978_307_200;

/**
 * First-time `container create` unpacks OCI layers and fetches the default
 * Linux kernel/init image, emitting several hundred KB of spinner frames on
 * stderr. Keep a generous stderr cap so unpack progress never aborts creation.
 */
const APPLE_CONTAINER_MAX_STDERR_BYTES = 4 * 1024 * 1024;
const APPLE_CONTAINER_CREATE_TIMEOUT_MS = 120_000;
const APPLE_CONTAINER_START_TIMEOUT_MS = 60_000;

export type AppleContainerProviderOptions = {
  binary?: string;
  /** Optional canonical root directory that `harnessHomeHostDir` must stay inside. */
  allowedHarnessHomeRoot?: string;
  runCommand?: OciCommandRunner;
};

const defaultRunCommand: OciCommandRunner = async (binary, args, options) => {
  try {
    const result = await execSystemFile(binary, args, {
      timeoutMs: options?.timeoutMs ?? 30_000,
      maxStderrBytes: APPLE_CONTAINER_MAX_STDERR_BYTES,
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

function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "lease";
}

function parseAppleSystemStatusRunning(stdout: string): boolean {
  const match = /^\s*status\s+(\S+)/im.exec(stdout);
  if (!match) return true;
  return match[1]!.toLowerCase() === "running";
}

function parseAppleStartedDateMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.round((value + APPLE_REFERENCE_DATE_EPOCH_SECONDS) * 1000);
}

function extractMountVolumes(mounts: unknown): string[] {
  if (!Array.isArray(mounts)) return [];
  const volumes: string[] = [];
  for (const entry of mounts) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const type = rec.type;
    if (type && typeof type === "object" && "volume" in (type as Record<string, unknown>)) {
      const vol = (type as { volume?: { name?: unknown } }).volume;
      if (typeof vol?.name === "string" && vol.name.trim()) {
        volumes.push(vol.name.trim());
      }
    } else if (typeof rec.source === "string" && rec.source.trim() && rec.type === "volume") {
      volumes.push(rec.source.trim());
    }
  }
  return volumes;
}

export class AppleContainerSandboxProvider implements SandboxProvider {
  readonly id = "apple-container" as const;
  private readonly binary: string;
  private readonly allowedHarnessHomeRoot?: string;
  private readonly run: OciCommandRunner;

  constructor(options: AppleContainerProviderOptions = {}) {
    this.binary = options.binary ?? "container";
    this.allowedHarnessHomeRoot = options.allowedHarnessHomeRoot;
    this.run = options.runCommand ?? defaultRunCommand;
  }

  async health(): Promise<SandboxProviderHealth> {
    const checkedAt = Date.now();
    const versionRes = await this.run(this.binary, ["--version"], { timeoutMs: 5_000 });
    if (versionRes.exitCode !== 0) {
      return {
        id: "apple-container",
        available: false,
        reason: versionRes.stderr.trim() || "Apple container CLI is not installed",
        checkedAt,
      };
    }

    const versionLine = versionRes.stdout.trim();
    const statusRes = await this.run(this.binary, ["system", "status"], { timeoutMs: 5_000 });
    if (statusRes.exitCode !== 0 || !parseAppleSystemStatusRunning(statusRes.stdout)) {
      return {
        id: "apple-container",
        available: false,
        reason:
          statusRes.stderr.trim()
          || statusRes.stdout.trim()
          || "Apple container system is not started (run `container system start`)",
        engine: { name: "apple-container", version: versionLine },
        checkedAt,
      };
    }

    return {
      id: "apple-container",
      available: true,
      engine: { name: "apple-container", version: versionLine, context: "local" },
      checkedAt,
    };
  }

  async describe(spec: SandboxSpec): Promise<SandboxCapabilities> {
    const networkMode: SandboxNetwork = spec.config.network ?? "open";
    const credentialMode: SandboxCredentialMode = spec.config.credentialMode ?? "sandbox_signin";
    const hostPathsVisible: string[] = [];
    if (spec.harnessHomeHostDir) {
      hostPathsVisible.push(spec.harnessHomeHostDir);
    }

    const networkEnforced = networkMode === "none";
    return {
      boundary: {
        value: "vm",
        enforcement: {
          level: "sandbox_native",
          trust: "enforced",
          reason: "Apple container runs each container in an isolated lightweight Linux microVM.",
        },
      },
      sharedKernelWithHost: false,
      filesystem: {
        value: "copy_in",
        hostPathsVisible,
        enforcement: {
          level: "sandbox_native",
          trust: "enforced",
          reason: "Repository seeded via copy_in into isolated guest filesystem.",
        },
      },
      network: {
        value: networkMode,
        hostLoopbackReachable: !networkEnforced,
        lanReachable: !networkEnforced,
        tailnetReachable: !networkEnforced,
        ...(networkMode === "egress_allowlist" ? { egressAllow: [...(spec.config.egress ?? [])] } : {}),
        enforcement: networkEnforced
          ? {
              level: "sandbox_native",
              trust: "enforced",
              reason: "Apple container --network none --no-dns disables guest networking (loopback only).",
            }
          : {
              level: "advisory",
              trust: "declared",
              reason:
                networkMode === "egress_allowlist"
                  ? "Apple container --internal creates a hostOnly vmnet bridge; host-isolated egress allowlisting is not provisioned on apple-container."
                  : "Apple container default vmnet NAT can reach host, LAN, and external networks.",
            },
      },
      credentials: {
        value: [credentialMode],
        exposures: [...(spec.exposures ?? [])],
        enforcement: credentialMode === "proxied"
          ? {
              level: "advisory",
              trust: "declared",
              reason: "Proxied credentials require a provisioned egress sidecar.",
            }
          : {
              level: "sandbox_native",
              trust: "enforced",
            },
      },
      gui: "none",
      persistence: spec.config.profileVolume ? "profile_volume" : "ephemeral",
      platforms: ["linux/arm64"],
      ports: true,
      snapshots: false,
      startup: "seconds",
    };
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const validated = validateSandboxProfileConfig(spec.config);
    if (!validated.ok) {
      throw new Error(`Invalid Apple container sandbox profile '${spec.profile}': ${validated.error}`);
    }
    const imageRef = spec.config.image?.trim();
    if (!imageRef) {
      throw new Error(`Sandbox profile '${spec.profile}' requires an OCI image ref.`);
    }
    if (spec.config.network === "egress_allowlist") {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests network 'egress_allowlist', which is not provisioned on apple-container.`,
      );
    }
    if (spec.config.credentialMode === "proxied") {
      throw new Error(
        `Sandbox profile '${spec.profile}' requests credentialMode 'proxied', which is not provisioned on apple-container.`,
      );
    }

    let canonicalHarnessHome: string | undefined;
    if (spec.harnessHomeHostDir) {
      canonicalHarnessHome = await validateHarnessHomeHostDir(
        spec.harnessHomeHostDir,
        this.allowedHarnessHomeRoot,
      );
    }

    const declared = await this.describe(spec);
    const name = `scout-sbx-${sanitizeName(spec.leaseId)}-g${spec.generation}`;
    const args: string[] = [
      "create",
      "--name",
      name,
      "--init",
      "--cap-drop",
      "ALL",
      "--label",
      `${SANDBOX_LABEL_KEYS.lease}=${spec.leaseId}`,
      "--label",
      `${SANDBOX_LABEL_KEYS.node}=${spec.ownerNodeId}`,
      "--label",
      `${SANDBOX_LABEL_KEYS.generation}=${spec.generation}`,
      "--label",
      `${SANDBOX_LABEL_KEYS.profile}=${spec.profile}`,
      "--workdir",
      "/workspace",
      "--entrypoint",
      "/bin/sh",
    ];
    if (spec.config.cpus) args.push("--cpus", String(spec.config.cpus));
    if (spec.config.memoryMb) args.push("--memory", `${spec.config.memoryMb}M`);
    if (spec.config.network === "none") {
      args.push("--network", "none", "--no-dns");
    }
    if (spec.config.profileVolume) {
      args.push("--mount", `type=volume,source=${spec.config.profileVolume},target=/scout-profile`);
    }
    if (canonicalHarnessHome) {
      args.push("--volume", `${canonicalHarnessHome}:/scout-harness-home`);
    }
    args.push(imageRef, "-c", "trap 'exit 0' TERM INT; while :; do sleep 60; done");

    const createRes = await this.run(this.binary, args, {
      timeoutMs: APPLE_CONTAINER_CREATE_TIMEOUT_MS,
    });
    if (createRes.exitCode !== 0) {
      throw new Error(`Failed to create Apple container ${name}: ${createRes.stderr.trim()}`);
    }
    const startRes = await this.run(this.binary, ["start", name], {
      timeoutMs: APPLE_CONTAINER_START_TIMEOUT_MS,
    });
    if (startRes.exitCode !== 0) {
      await this.run(this.binary, ["delete", "--force", name]).catch(() => undefined);
      throw new Error(`Failed to start Apple container ${name}: ${startRes.stderr.trim()}`);
    }

    return {
      leaseId: spec.leaseId,
      provider: "apple-container",
      resourceId: name,
      context: "local",
      image: { ref: imageRef },
      declared,
    };
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    if (input.command.length === 0) {
      throw new Error("Apple container exec requires a non-empty command.");
    }
    if (!handle.resourceId || handle.resourceId.startsWith("-")) {
      throw new Error(`Invalid Apple container resourceId: ${handle.resourceId}`);
    }
    if (!input.command[0] || input.command[0].startsWith("-")) {
      throw new Error(`Invalid Apple container exec executable: ${input.command[0] ?? ""}`);
    }
    const args = ["exec", "-i"];
    if (input.tty) args.push("-t");
    if (input.cwd) args.push("--workdir", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      args.push("--env", `${key}=${value}`);
    }
    // Apple `container exec` treats a literal `--` after `<container-id>` as the
    // target executable name, so pass `<container-id>` followed directly by command args.
    args.push(handle.resourceId, ...input.command);

    return spawnSandboxProcess(this.binary, args, {
      stdin: input.stdin,
    });
  }

  async copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void> {
    if (!input.to || !input.to.startsWith("/") || input.to.includes("\0")) {
      throw new Error(`Invalid Apple container copyIn target: ${input.to}`);
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
    const fh = await open(input.tarPath, openFlags);
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new Error(`Apple container copyIn source must be a regular file: ${input.tarPath}`);
      }
      const proc = await this.exec(handle, {
        command: ["sh", "-c", 'mkdir -p -- "$1" && tar -xf - -C "$1"', "--", input.to],
        stdin: "pipe",
      });
      const stderrChunks: Buffer[] = [];
      proc.stderr?.on("data", (chunk) => {
        if (stderrChunks.length < 16) {
          stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
        }
      });

      const stdin = proc.stdin as (SandboxWritableStream & {
        on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
        once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
        off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
        destroy?: () => void;
      }) | null;
      if (!stdin) {
        proc.kill("SIGKILL");
        await proc.exitCode.catch(() => 1);
        throw new Error("Apple container copyIn failed: exec stdin pipe unavailable.");
      }

      let stdinError: Error | null = null;
      stdin.on?.("error", (error: unknown) => {
        stdinError = error instanceof Error ? error : new Error(String(error));
      });

      const readStream = fh.createReadStream({ autoClose: false });
      try {
        for await (const chunk of readStream) {
          if (stdinError) throw stdinError;
          const ok = stdin.write(chunk as Uint8Array);
          if (ok === false && typeof stdin.once === "function") {
            await new Promise<void>((resolveDrain, rejectDrain) => {
              const onDrain = () => {
                stdin.off?.("error", onErr);
                stdin.off?.("close", onClose);
                resolveDrain();
              };
              const onErr = (error: unknown) => {
                stdin.off?.("drain", onDrain);
                stdin.off?.("close", onClose);
                rejectDrain(error instanceof Error ? error : new Error(String(error)));
              };
              const onClose = () => {
                stdin.off?.("drain", onDrain);
                stdin.off?.("error", onErr);
                rejectDrain(stdinError ?? new Error("Apple container copyIn stdin closed early."));
              };
              stdin.once?.("drain", onDrain);
              stdin.once?.("error", onErr);
              stdin.once?.("close", onClose);
            });
          }
        }
        if (stdinError) throw stdinError;
        stdin.end();
      } catch (streamError) {
        readStream.destroy();
        if (typeof stdin.destroy === "function") {
          stdin.destroy();
        } else {
          stdin.end();
        }
        proc.kill("SIGKILL");
        await proc.exitCode.catch(() => 1);
        throw streamError;
      }

      const code = await proc.exitCode;
      if (code !== 0) {
        const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
        throw new Error(
          `Apple container copyIn failed with exit code ${code}${detail ? `: ${detail}` : ""}.`,
        );
      }
    } finally {
      await fh.close().catch(() => undefined);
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
    const res = await this.run(this.binary, ["stop", "--time", "5", handle.resourceId]);
    if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
      throw new Error(`Failed to stop Apple container ${handle.resourceId}: ${res.stderr.trim()}`);
    }
  }

  async destroy(handle: SandboxHandle, _opts: { keepVolumes: boolean }): Promise<void> {
    const res = await this.run(this.binary, ["delete", "--force", handle.resourceId]);
    if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
      throw new Error(`Failed to destroy Apple container ${handle.resourceId}: ${res.stderr.trim()}`);
    }
  }

  async list(filter: { ownerNodeId: string }): Promise<SandboxResourceRecord[]> {
    const res = await this.run(this.binary, ["list", "--all", "--format", "json"]);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to list Apple containers: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    if (!res.stdout.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch (error) {
      throw new Error(`Malformed JSON from Apple container list: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error("Unexpected non-array response from Apple container list.");
    }
    const records: SandboxResourceRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const config = (obj.configuration && typeof obj.configuration === "object"
        ? obj.configuration
        : obj) as Record<string, unknown>;
      const labels = (config.labels && typeof config.labels === "object"
        ? config.labels
        : {}) as Record<string, string>;
      if (labels[SANDBOX_LABEL_KEYS.node] !== filter.ownerNodeId) continue;
      const id = String(config.id ?? obj.id ?? "");
      if (!id) continue;
      const genRaw = labels[SANDBOX_LABEL_KEYS.generation];
      const generation = genRaw && /^\d+$/.test(genRaw) ? Number.parseInt(genRaw, 10) : undefined;
      const createdAt = parseAppleStartedDateMs(obj.startedDate);
      const volumes = extractMountVolumes(config.mounts);
      records.push({
        provider: "apple-container",
        resourceId: id,
        leaseId: labels[SANDBOX_LABEL_KEYS.lease],
        ownerNodeId: labels[SANDBOX_LABEL_KEYS.node],
        ...(generation !== undefined ? { generation } : {}),
        profile: labels[SANDBOX_LABEL_KEYS.profile],
        running: String(obj.status ?? "").toLowerCase() === "running",
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(volumes.length > 0 ? { volumes } : {}),
      });
    }
    return records;
  }
}
