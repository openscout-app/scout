/**
 * Apple `container` CLI sandbox provider (VM-per-container on macOS).
 *
 * Uses Apple's native `container` tool (e.g. `/opt/homebrew/bin/container`),
 * where every container runs inside its own lightweight Linux microVM
 * (`boundary: "vm"`, `sharedKernelWithHost: false`) with zero Docker daemon
 * requirement.
 */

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
import {
  isEngineNotFoundError,
  streamCopyOutProcess,
  validateHarnessHomeHostDir,
  type OciCommandRunner,
} from "./oci.js";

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
    if (statusRes.exitCode !== 0) {
      return {
        id: "apple-container",
        available: false,
        reason: statusRes.stderr.trim() || "Apple container system is not started (run `container system start`)",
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

    // Until Apple `container` network loopback isolation and an egress/auth sidecar
    // are provisioned, only `network === "none"` carries `trust: "enforced"` for
    // network restriction, and `proxied` credentials remain declared/advisory.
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
          ? { level: "sandbox_native", trust: "enforced", reason: "Network disabled on guest VM." }
          : {
              level: "advisory",
              trust: "declared",
              reason: "Apple container egress allowlisting requires a verified internal network + sidecar.",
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
    ];
    if (spec.config.cpus) args.push("--cpus", String(spec.config.cpus));
    if (spec.config.memoryMb) args.push("--memory", `${spec.config.memoryMb}M`);
    if (spec.config.network === "none") args.push("--network", "none");
    if (spec.config.profileVolume) {
      args.push("--mount", `type=volume,source=${spec.config.profileVolume},target=/scout-profile`);
    }
    if (canonicalHarnessHome) {
      args.push("--volume", `${canonicalHarnessHome}:/scout-harness-home`);
    }
    args.push(imageRef, "sleep", "infinity");

    const createRes = await this.run(this.binary, args);
    if (createRes.exitCode !== 0) {
      throw new Error(`Failed to create Apple container ${name}: ${createRes.stderr.trim()}`);
    }
    const startRes = await this.run(this.binary, ["start", name]);
    if (startRes.exitCode !== 0) {
      await this.run(this.binary, ["rm", "-f", name]).catch(() => undefined);
      throw new Error(`Failed to start Apple container ${name}: ${startRes.stderr.trim()}`);
    }

    return {
      leaseId: spec.leaseId,
      provider: "apple-container",
      resourceId: name,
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
    const args = ["exec", "-i"];
    if (input.tty) args.push("-t");
    if (input.cwd) args.push("--workdir", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      args.push("--env", `${key}=${value}`);
    }
    args.push(handle.resourceId, ...input.command);

    return spawnSandboxProcess(this.binary, args, {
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
      throw new Error(`Apple container copyIn failed with exit code ${code}.`);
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
    const res = await this.run(this.binary, ["stop", handle.resourceId]);
    if (res.exitCode !== 0 && !isEngineNotFoundError(res.stderr)) {
      throw new Error(`Failed to stop Apple container ${handle.resourceId}: ${res.stderr.trim()}`);
    }
  }

  async destroy(handle: SandboxHandle, _opts: { keepVolumes: boolean }): Promise<void> {
    const res = await this.run(this.binary, ["rm", "-f", handle.resourceId]);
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
      records.push({
        provider: "apple-container",
        resourceId: id,
        leaseId: labels[SANDBOX_LABEL_KEYS.lease],
        ownerNodeId: labels[SANDBOX_LABEL_KEYS.node],
        ...(generation !== undefined ? { generation } : {}),
        profile: labels[SANDBOX_LABEL_KEYS.profile],
        running: String(obj.status ?? "").toLowerCase() === "running",
      });
    }
    return records;
  }
}
