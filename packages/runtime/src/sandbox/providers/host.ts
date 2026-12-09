/**
 * Tier 0 `host` sandbox provider: describes local host execution honestly.
 *
 * Host runs share the operator's kernel, loopback, and ambient harness logins.
 * Because `describe()` reports `boundary: "none"` (or `"process"` when the
 * harness's native sandbox is requested, at `trust: "declared"`), any agent
 * requiring `boundary: ["container", "vm"]` or `hostLoopbackReachable: false`
 * fails closed instead of silently running on the host.
 */

import { spawnSandboxProcess } from "../spawn.js";
import type {
  SandboxCapabilities,
  SandboxCopyReceipt,
  SandboxExecInput,
  SandboxHandle,
  SandboxProcess,
  SandboxProvider,
  SandboxProviderHealth,
  SandboxResourceRecord,
  SandboxSpec,
} from "@openscout/protocol";

export class HostSandboxProvider implements SandboxProvider {
  readonly id = "host" as const;

  async health(): Promise<SandboxProviderHealth> {
    return {
      id: "host",
      available: true,
      engine: {
        name: "host",
        version: `${process.platform}/${process.arch}`,
      },
      checkedAt: Date.now(),
    };
  }

  async describe(_spec: SandboxSpec): Promise<SandboxCapabilities> {
    const platform =
      process.platform === "darwin"
        ? "darwin/arm64"
        : process.arch === "arm64"
          ? "linux/arm64"
          : "linux/amd64";
    return {
      boundary: {
        value: "none",
        enforcement: {
          level: "advisory",
          trust: "declared",
          reason: "Host execution shares the operator OS, filesystem, and loopback.",
        },
      },
      sharedKernelWithHost: true,
      filesystem: {
        value: "host_shared",
        hostPathsVisible: ["/"],
        enforcement: {
          level: "advisory",
          trust: "declared",
          reason: "Host process can access operator-readable paths.",
        },
      },
      network: {
        value: "open",
        hostLoopbackReachable: true,
        lanReachable: true,
        tailnetReachable: true,
        enforcement: {
          level: "advisory",
          trust: "declared",
          reason: "Host network stack is unrestricted.",
        },
      },
      credentials: {
        value: ["host_ambient"],
        exposures: ["host_ambient"],
        enforcement: {
          level: "advisory",
          trust: "declared",
          reason: "Host harnesses use the operator's ambient local accounts.",
        },
      },
      gui: process.platform === "darwin" ? "macos_desktop" : "none",
      persistence: "persistent_machine",
      platforms: [platform],
      ports: true,
      snapshots: false,
      startup: "subsecond",
    };
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    return {
      leaseId: spec.leaseId,
      provider: "host",
      resourceId: `host:${spec.leaseId}`,
      declared: await this.describe(spec),
    };
  }

  async exec(_handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    const [cmd, ...args] = input.command;
    if (!cmd) throw new Error("Sandbox exec requires a non-empty command.");
    return spawnSandboxProcess(cmd, args, {
      cwd: input.cwd,
      env: input.env ? { ...process.env, ...input.env } : process.env,
      stdin: input.stdin,
    });
  }

  async copyIn(): Promise<void> {
    // Host execution operates directly on its workspace directory.
  }

  async copyOut(_handle: SandboxHandle, input: { from: string; toHostPath: string; maxBytes: number }): Promise<SandboxCopyReceipt> {
    return { ok: true, bytes: 0, path: input.toHostPath };
  }

  async stop(): Promise<void> {}

  async destroy(): Promise<void> {}

  async list(): Promise<SandboxResourceRecord[]> {
    return [];
  }
}
