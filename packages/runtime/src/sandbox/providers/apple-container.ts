/**
 * Apple `container` CLI sandbox provider (VM-per-container on macOS).
 *
 * Uses Apple's native `container` tool (e.g. `/opt/homebrew/bin/container`),
 * where every container runs inside its own lightweight Linux microVM
 * (`boundary: "vm"`, `sharedKernelWithHost: false`) with zero Docker daemon
 * requirement.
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
import type { OciCommandRunner } from "./oci.js";

export type AppleContainerProviderOptions = {
  binary?: string;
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
  private readonly run: OciCommandRunner;

  constructor(options: AppleContainerProviderOptions = {}) {
    this.binary = options.binary ?? "container";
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
      engine: { name: "apple-container", version: versionLine },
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

    // Until Apple `container` network loopback isolation is verified on target macOS
    // builds, keep egress_allowlist enforcement declared unless network === "none".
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
        enforcement: {
          level: credentialMode === "proxied" ? "broker_native" : "sandbox_native",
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
    const imageRef = spec.config.image?.trim();
    if (!imageRef) {
      throw new Error(`Sandbox profile '${spec.profile}' requires an OCI image ref.`);
    }
    const declared = await this.describe(spec);
    const name = `scout-sbx-${sanitizeName(spec.leaseId)}`;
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
      args.push("--volume", `${spec.config.profileVolume}:/scout-profile`);
    }
    if (spec.harnessHomeHostDir) {
      args.push("--volume", `${spec.harnessHomeHostDir}:/scout-harness-home`);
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
      image: { ref: imageRef, digest: imageRef },
      declared,
    };
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    if (input.command.length === 0) {
      throw new Error("Apple container exec requires a non-empty command.");
    }
    const args = ["exec", "-i"];
    if (input.tty) args.push("-t");
    if (input.cwd) args.push("--workdir", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    args.push(handle.resourceId, ...input.command);

    return spawnSandboxProcess(this.binary, args, {
      stdin: input.stdin,
    });
  }

  async copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void> {
    const proc = await this.exec(handle, {
      command: ["sh", "-c", `mkdir -p "$1" && tar -xf - -C "$1"`, "--", input.to],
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
    input: { from: string; toHostPath: string; maxBytes: number },
  ): Promise<SandboxCopyReceipt> {
    const proc = await this.exec(handle, {
      command: ["cat", input.from],
      stdin: "ignore",
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let overflow = false;
    proc.stdout?.on("data", (chunk) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += bytes.byteLength;
      if (total <= input.maxBytes) {
        chunks.push(bytes);
      } else {
        overflow = true;
      }
    });
    const code = await proc.exitCode;
    if (code !== 0) {
      return { ok: false, bytes: 0, path: input.toHostPath, error: `copyOut exited with code ${code}` };
    }
    if (overflow) {
      return {
        ok: false,
        bytes: total,
        path: input.toHostPath,
        error: `Copied artifact exceeds maxBytes (${total} > ${input.maxBytes})`,
      };
    }
    await Bun.write(input.toHostPath, Buffer.concat(chunks));
    const fileStat = await stat(input.toHostPath);
    return { ok: true, bytes: fileStat.size, path: input.toHostPath };
  }

  async stop(handle: SandboxHandle, _reason: string): Promise<void> {
    await this.run(this.binary, ["stop", handle.resourceId]);
  }

  async destroy(handle: SandboxHandle, _opts: { keepVolumes: boolean }): Promise<void> {
    await this.run(this.binary, ["rm", "-f", handle.resourceId]);
  }

  async list(filter: { ownerNodeId: string }): Promise<SandboxResourceRecord[]> {
    const res = await this.run(this.binary, ["list", "--all", "--format", "json"]);
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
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
