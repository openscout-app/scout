/**
 * OCI container sandbox provider (OrbStack, Docker Desktop, Colima, Linux dockerd/podman).
 *
 * Isolation model:
 * - Every lease container is labelled with `app.openscout.lease`, `app.openscout.node`,
 *   `app.openscout.gen`, and `app.openscout.profile` so startup reclamation finds
 *   orphaned containers regardless of local DB state.
 * - When `network === "egress_allowlist"`, the harness container attaches to a per-lease
 *   `--internal` Docker network (no default gateway, blocking host loopback, LAN, and
 *   tailnet) while an optional egress sidecar bridges the allowlist and Scout talk-back.
 * - When `network === "none"`, the container runs with `--network none`.
 * - Never bind-mounts `~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`, Keychain, or host
 *   worktrees. Only an isolated `harnessHomeHostDir` (observed transcripts) and an
 *   optional named `profileVolume` (`sandbox_signin`) may be mounted.
 */

import { stat } from "node:fs/promises";
import { spawnSandboxProcess } from "../spawn.js";
import {
  SANDBOX_LABEL_KEYS,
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

export class OciSandboxProvider implements SandboxProvider {
  readonly id = "oci" as const;
  private readonly binary: string;
  private readonly defaultContext?: string;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly hostArch: string;
  private readonly run: OciCommandRunner;

  constructor(options: OciSandboxProviderOptions = {}) {
    this.binary = options.binary ?? "docker";
    this.defaultContext = options.defaultContext;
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
    const networkMode: SandboxNetwork = spec.config.network ?? "egress_allowlist";
    const internalOnly = networkMode === "none" || networkMode === "egress_allowlist";
    const credentialMode: SandboxCredentialMode = spec.config.credentialMode ?? "sandbox_signin";
    const sharedKernel = this.hostPlatform === "linux";
    const platform = this.hostArch === "arm64" ? "linux/arm64" : "linux/amd64";
    const hostPathsVisible: string[] = [];
    if (spec.harnessHomeHostDir) {
      hostPathsVisible.push(spec.harnessHomeHostDir);
    }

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
        hostLoopbackReachable: !internalOnly,
        lanReachable: !internalOnly,
        tailnetReachable: !internalOnly,
        ...(networkMode === "egress_allowlist" ? { egressAllow: [...(spec.config.egress ?? [])] } : {}),
        enforcement: {
          level: "container",
          trust: "enforced",
          reason: internalOnly
            ? networkMode === "none"
              ? "Container runs with --network none."
              : "Container attaches to a per-lease --internal network behind an egress sidecar."
            : "Container uses default bridge network (host loopback/LAN may be reachable).",
        },
      },
      credentials: {
        value: [credentialMode],
        exposures: [...(spec.exposures ?? [])],
        enforcement: {
          level: credentialMode === "proxied" ? "broker_native" : "container",
          trust: "enforced",
          reason:
            credentialMode === "proxied"
              ? "Credentials stay on the egress sidecar; harness container holds no API keys."
              : credentialMode === "sandbox_signin"
                ? "Separate login stored on a dedicated sandbox profile volume."
                : credentialMode === "injected_bearer"
                  ? "Explicitly consented bearer token injected into sandbox environment."
                  : "No host credentials mounted.",
        },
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
    const imageRef = spec.config.image?.trim();
    if (!imageRef) {
      throw new Error(`Sandbox profile '${spec.profile}' requires an OCI image ref.`);
    }
    const context = spec.config.context;
    const declared = await this.describe(spec);
    const leaseToken = sanitizeContainerToken(spec.leaseId);
    const containerName = `scout-sbx-${leaseToken}`;
    const networkMode: SandboxNetwork = spec.config.network ?? "egress_allowlist";
    let networkId: string | undefined;

    if (networkMode === "egress_allowlist") {
      const netName = `scout-sbx-net-${leaseToken}`;
      const netRes = await this.run(
        this.binary,
        this.withContext(
          [
            "network",
            "create",
            "--internal",
            "--label",
            `${SANDBOX_LABEL_KEYS.lease}=${spec.leaseId}`,
            "--label",
            `${SANDBOX_LABEL_KEYS.node}=${spec.ownerNodeId}`,
            "--label",
            `${SANDBOX_LABEL_KEYS.generation}=${spec.generation}`,
            netName,
          ],
          context,
        ),
      );
      if (netRes.exitCode !== 0 && !netRes.stderr.includes("already exists")) {
        throw new Error(`Failed to create internal sandbox network ${netName}: ${netRes.stderr.trim()}`);
      }
      networkId = netName;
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
    if (spec.harnessHomeHostDir) {
      createArgs.push("--mount", `type=bind,source=${spec.harnessHomeHostDir},target=/scout-harness-home`);
    }
    if (spec.talkbackUrl) {
      createArgs.push("--env", `OPENSCOUT_TALKBACK_URL=${spec.talkbackUrl}`);
    }

    createArgs.push(imageRef, "sleep", "infinity");

    const createRes = await this.run(this.binary, this.withContext(createArgs, context));
    if (createRes.exitCode !== 0) {
      if (networkId) {
        await this.run(this.binary, this.withContext(["network", "rm", networkId], context)).catch(() => undefined);
      }
      throw new Error(`Failed to create OCI sandbox container ${containerName}: ${createRes.stderr.trim()}`);
    }

    const resourceId = createRes.stdout.trim() || containerName;
    const startRes = await this.run(this.binary, this.withContext(["start", resourceId], context));
    if (startRes.exitCode !== 0) {
      await this.run(this.binary, this.withContext(["rm", "-f", resourceId], context)).catch(() => undefined);
      if (networkId) {
        await this.run(this.binary, this.withContext(["network", "rm", networkId], context)).catch(() => undefined);
      }
      throw new Error(`Failed to start OCI sandbox container ${resourceId}: ${startRes.stderr.trim()}`);
    }

    const digestRes = await this.run(
      this.binary,
      this.withContext(["image", "inspect", "--format", "{{index .RepoDigests 0}}", imageRef], context),
    );
    const digest = digestRes.exitCode === 0 && digestRes.stdout.trim()
      ? digestRes.stdout.trim()
      : imageRef;

    return {
      leaseId: spec.leaseId,
      provider: "oci",
      resourceId,
      ...(networkId ? { networkId } : {}),
      image: { ref: imageRef, digest },
      declared,
    };
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    if (input.command.length === 0) {
      throw new Error("OCI sandbox exec requires a non-empty command.");
    }
    const execArgs = ["exec", "-i"];
    if (input.tty) execArgs.push("-t");
    if (input.cwd) execArgs.push("--workdir", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      execArgs.push("--env", `${key}=${value}`);
    }
    execArgs.push(handle.resourceId, ...input.command);

    return spawnSandboxProcess(this.binary, this.withContext(execArgs), {
      stdin: input.stdin,
    });
  }

  async copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void> {
    await this.run(this.binary, this.withContext(["exec", handle.resourceId, "mkdir", "-p", input.to]));
    const cpRes = await this.run(
      this.binary,
      this.withContext(["cp", input.tarPath, `${handle.resourceId}:/tmp/scout-seed.tar`]),
      { timeoutMs: 60_000 },
    );
    if (cpRes.exitCode !== 0) {
      throw new Error(`Failed to copy seed tar into container ${handle.resourceId}: ${cpRes.stderr.trim()}`);
    }
    const extractRes = await this.run(
      this.binary,
      this.withContext([
        "exec",
        handle.resourceId,
        "sh",
        "-c",
        `tar -xf /tmp/scout-seed.tar -C "$1" && rm -f /tmp/scout-seed.tar`,
        "--",
        input.to,
      ]),
      { timeoutMs: 60_000 },
    );
    if (extractRes.exitCode !== 0) {
      throw new Error(`Failed to extract seed tar inside container ${handle.resourceId}: ${extractRes.stderr.trim()}`);
    }
  }

  async copyOut(
    handle: SandboxHandle,
    input: { from: string; toHostPath: string; maxBytes: number },
  ): Promise<SandboxCopyReceipt> {
    const cpRes = await this.run(
      this.binary,
      this.withContext(["cp", `${handle.resourceId}:${input.from}`, input.toHostPath]),
      { timeoutMs: 60_000 },
    );
    if (cpRes.exitCode !== 0) {
      return { ok: false, bytes: 0, path: input.toHostPath, error: cpRes.stderr.trim() };
    }
    const fileStat = await stat(input.toHostPath);
    if (fileStat.size > input.maxBytes) {
      return {
        ok: false,
        bytes: fileStat.size,
        path: input.toHostPath,
        error: `Copied artifact exceeds maxBytes (${fileStat.size} > ${input.maxBytes})`,
      };
    }
    return { ok: true, bytes: fileStat.size, path: input.toHostPath };
  }

  async stop(handle: SandboxHandle, _reason: string): Promise<void> {
    await this.run(this.binary, this.withContext(["stop", "-t", "5", handle.resourceId]));
    if (handle.sidecarResourceId) {
      await this.run(this.binary, this.withContext(["stop", "-t", "5", handle.sidecarResourceId]));
    }
  }

  async destroy(handle: SandboxHandle, opts: { keepVolumes: boolean }): Promise<void> {
    const rmArgs = opts.keepVolumes ? ["rm", "-f", handle.resourceId] : ["rm", "-f", "-v", handle.resourceId];
    await this.run(this.binary, this.withContext(rmArgs));
    if (handle.sidecarResourceId) {
      await this.run(this.binary, this.withContext(["rm", "-f", handle.sidecarResourceId]));
    }
    if (handle.networkId) {
      await this.run(this.binary, this.withContext(["network", "rm", handle.networkId])).catch(() => undefined);
    }
  }

  async list(filter: { ownerNodeId: string }): Promise<SandboxResourceRecord[]> {
    const res = await this.run(
      this.binary,
      this.withContext([
        "ps",
        "-a",
        "--filter",
        `label=${SANDBOX_LABEL_KEYS.node}=${filter.ownerNodeId}`,
        "--format",
        "{{.ID}}\t{{.State}}\t{{.Labels}}",
      ]),
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];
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
