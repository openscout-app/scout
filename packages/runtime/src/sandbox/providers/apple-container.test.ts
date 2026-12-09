import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProcess, SandboxSpec } from "@openscout/protocol";

import { execSystemFile } from "../../system-probes/exec.js";
import { AppleContainerSandboxProvider } from "./apple-container.js";
import type { OciCommandResult, OciCommandRunner } from "./oci.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

function makeSpec(overrides: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    leaseId: "lease-apple-1",
    ownerNodeId: "node-mac-1",
    generation: 2,
    profile: "offline-vm",
    config: {
      provider: "apple-container",
      image: "node:24-bookworm-slim",
      cpus: 2,
      memoryMb: 1024,
      network: "none",
      credentialMode: "none",
    },
    ...overrides,
  };
}

describe("AppleContainerSandboxProvider", () => {
  test("health parses real v0.12.1 version and system status", async () => {
    const calls: string[][] = [];
    const runCommand: OciCommandRunner = async (_bin, args) => {
      calls.push(args);
      if (args[0] === "--version") {
        return {
          stdout: "container CLI version 0.12.1 (build: release, commit: abcdef)\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "system" && args[1] === "status") {
        return {
          stdout: "FIELD              VALUE\nstatus             running\napiserver.version  container-apiserver version 0.12.1\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };

    const provider = new AppleContainerSandboxProvider({ runCommand });
    const health = await provider.health();
    expect(health.available).toBe(true);
    expect(health.engine).toEqual({
      name: "apple-container",
      version: "container CLI version 0.12.1 (build: release, commit: abcdef)",
      context: "local",
    });
    expect(calls).toEqual([["--version"], ["system", "status"]]);
  });

  test("health reports unavailable when apiserver is stopped", async () => {
    const provider = new AppleContainerSandboxProvider({
      runCommand: async (_bin, args) => {
        if (args[0] === "--version") {
          return { stdout: "container CLI version 0.12.1\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout: "",
          stderr: "apiserver is not running and not registered with launchd\n",
          exitCode: 1,
        };
      },
    });
    const health = await provider.health();
    expect(health.available).toBe(false);
    expect(health.reason).toContain("apiserver is not running");
  });

  test("create passes v0.12.1 hardened flags, rolls back with delete --force on start failure, and fails closed on unprovisioned modes", async () => {
    const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
    const provider = new AppleContainerSandboxProvider({
      runCommand: async (_bin, args, opts): Promise<OciCommandResult> => {
        calls.push({ args, timeoutMs: opts?.timeoutMs });
        if (args[0] === "create") {
          return { stdout: "scout-sbx-lease-apple-1-g2\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "start") {
          return { stdout: "scout-sbx-lease-apple-1-g2\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const handle = await provider.create(makeSpec());
    expect(handle.provider).toBe("apple-container");
    expect(handle.resourceId).toBe("scout-sbx-lease-apple-1-g2");
    expect(handle.context).toBe("local");
    expect(handle.declared.network.enforcement.trust).toBe("enforced");
    expect(handle.declared.network.hostLoopbackReachable).toBe(false);

    const createCall = calls[0]!;
    expect(createCall.timeoutMs).toBe(120_000);
    expect(createCall.args).toContain("--init");
    expect(createCall.args).toContain("--cap-drop");
    expect(createCall.args).toContain("ALL");
    expect(createCall.args).toContain("--network");
    expect(createCall.args).toContain("none");
    expect(createCall.args).toContain("--no-dns");
    expect(createCall.args).toContain("--entrypoint");
    expect(createCall.args).toContain("/bin/sh");
    expect(createCall.args).toContain("--cpus");
    expect(createCall.args).toContain("2");
    expect(createCall.args).toContain("--memory");
    expect(createCall.args).toContain("1024M");
    expect(calls[1]!.args).toEqual(["start", "scout-sbx-lease-apple-1-g2"]);

    // Verify rollback uses `delete --force` when `start` fails.
    const rollbackCalls: string[][] = [];
    const failingStartProvider = new AppleContainerSandboxProvider({
      runCommand: async (_bin, args) => {
        rollbackCalls.push(args);
        if (args[0] === "create") return { stdout: "scout-sbx-lease-apple-1-g2\n", stderr: "", exitCode: 0 };
        if (args[0] === "start") return { stdout: "", stderr: "boot error", exitCode: 1 };
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(failingStartProvider.create(makeSpec())).rejects.toThrow("Failed to start Apple container");
    expect(rollbackCalls[2]).toEqual(["delete", "--force", "scout-sbx-lease-apple-1-g2"]);

    // Verify fail-closed refusal of egress_allowlist and proxied on apple-container.
    await expect(
      provider.create(makeSpec({
        config: {
          provider: "apple-container",
          image: "node:24-bookworm-slim",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
        },
      })),
    ).rejects.toThrow(/egress_allowlist.*not provisioned/);
  });

  test("list parses real v0.12.1 JSON output, filters by ownerNodeId, and converts CoreFoundation startedDate", async () => {
    const sampleJson = JSON.stringify([
      {
        startedDate: 818502560.5,
        status: "running",
        networks: [],
        configuration: {
          id: "scout-sbx-lease-apple-1-g2",
          labels: {
            "app.openscout.lease": "lease-apple-1",
            "app.openscout.node": "node-mac-1",
            "app.openscout.gen": "2",
            "app.openscout.profile": "offline-vm",
          },
          mounts: [
            { type: { volume: { name: "scout-prof-1" } }, destination: "/scout-profile" },
          ],
        },
      },
      {
        startedDate: 818502560.5,
        status: "stopped",
        networks: [],
        configuration: {
          id: "scout-sbx-other-node",
          labels: {
            "app.openscout.lease": "lease-other",
            "app.openscout.node": "node-other",
            "app.openscout.gen": "1",
            "app.openscout.profile": "offline-vm",
          },
          mounts: [],
        },
      },
    ]);

    const provider = new AppleContainerSandboxProvider({
      runCommand: async () => ({ stdout: sampleJson, stderr: "", exitCode: 0 }),
    });

    const records = await provider.list({ ownerNodeId: "node-mac-1" });
    expect(records).toEqual([
      {
        provider: "apple-container",
        resourceId: "scout-sbx-lease-apple-1-g2",
        leaseId: "lease-apple-1",
        ownerNodeId: "node-mac-1",
        generation: 2,
        profile: "offline-vm",
        running: true,
        createdAt: Math.round((818502560.5 + 978_307_200) * 1000),
        volumes: ["scout-prof-1"],
      },
    ]);
  });

  test("stop and destroy use canonical v0.12.1 commands and ignore Apple notFound errors", async () => {
    const calls: string[][] = [];
    const provider = new AppleContainerSandboxProvider({
      runCommand: async (_bin, args) => {
        calls.push(args);
        return {
          stdout: "",
          stderr: 'Error: internalError: "failed to delete container" (cause: "notFound: "container with ID scout-sbx-1 not found"")',
          exitCode: 1,
        };
      },
    });
    const handle = {
      leaseId: "lease-1",
      provider: "apple-container" as const,
      resourceId: "scout-sbx-1",
      declared: await provider.describe(makeSpec()),
    };

    await provider.stop(handle, "release");
    await provider.destroy(handle, { keepVolumes: false });
    expect(calls).toEqual([
      ["stop", "--time", "5", "scout-sbx-1"],
      ["delete", "--force", "scout-sbx-1"],
    ]);
  });

  test("exec rejects leading-dash executable or invalid env var names", async () => {
    const provider = new AppleContainerSandboxProvider();
    const handle = {
      leaseId: "lease-1",
      provider: "apple-container" as const,
      resourceId: "scout-sbx-1",
      declared: await provider.describe(makeSpec()),
    };

    await expect(provider.exec(handle, { command: [] })).rejects.toThrow("non-empty command");
    await expect(provider.exec(handle, { command: ["--version"] })).rejects.toThrow("Invalid Apple container exec executable");
    await expect(
      provider.exec(handle, { command: ["sh", "-c", "true"], env: { "BAD-KEY": "1" } }),
    ).rejects.toThrow("Invalid environment variable name");
  });

  test("copyIn pre-opens archive before spawning exec and kills/reaps child on transfer failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scout-apple-copyin-"));
    tempDirs.push(dir);
    const missingTar = join(dir, "does-not-exist.tar");
    const validTar = join(dir, "seed.tar");
    await writeFile(validTar, Buffer.alloc(128 * 1024, 0x42));

    let execCount = 0;
    const provider = new AppleContainerSandboxProvider();
    const handle = {
      leaseId: "lease-1",
      provider: "apple-container" as const,
      resourceId: "scout-sbx-1",
      declared: await provider.describe(makeSpec()),
    };

    // Missing archive MUST reject before spawning any child process.
    const originalExec = provider.exec.bind(provider);
    provider.exec = async (...args) => {
      execCount += 1;
      return originalExec(...args);
    };
    await expect(provider.copyIn(handle, { tarPath: missingTar, to: "/workspace" })).rejects.toThrow();
    expect(execCount).toBe(0);

    // Directory path MUST also reject before spawning any child process.
    await expect(provider.copyIn(handle, { tarPath: dir, to: "/workspace" })).rejects.toThrow(/regular file/);
    expect(execCount).toBe(0);

    // FIFO with no writer MUST reject promptly (non-blocking open) with zero children spawned.
    if (process.platform !== "win32") {
      const fifoPath = join(dir, "no-writer.fifo");
      const mkfifoRes = await execSystemFile("mkfifo", [fifoPath], { timeoutMs: 5_000 });
      expect(mkfifoRes.exitCode).toBe(0);
      const started = Date.now();
      await expect(provider.copyIn(handle, { tarPath: fifoPath, to: "/workspace" })).rejects.toThrow(/regular file/);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(execCount).toBe(0);
    }

    // Mid-transfer stdin failure MUST kill the child (SIGKILL) and await exitCode (reap).
    let killedWith: string | undefined;
    let resolveExit!: (code: number) => void;
    let reaped = false;
    provider.exec = async (): Promise<SandboxProcess> => {
      execCount += 1;
      const stdinEmitter = new EventEmitter();
      const fakeStdin = Object.assign(stdinEmitter, {
        write() {
          queueMicrotask(() => {
            stdinEmitter.emit("error", new Error("EPIPE simulated"));
          });
          return false;
        },
        end() {},
        destroy() {},
      });
      const exitCode = new Promise<number>((resolve) => {
        resolveExit = (code) => {
          reaped = true;
          resolve(code);
        };
      });
      return {
        stdin: fakeStdin,
        stdout: null,
        stderr: null,
        exitCode,
        kill(signal?: string) {
          killedWith = signal;
          resolveExit(137);
        },
      };
    };

    await expect(provider.copyIn(handle, { tarPath: validTar, to: "/workspace" })).rejects.toThrow(/EPIPE simulated/);
    expect(execCount).toBe(1);
    expect(killedWith).toBe("SIGKILL");
    expect(reaped).toBe(true);

    // Backpressure (`write()` returns false, then emits `drain`) streams all bytes cleanly.
    let receivedBytes = 0;
    provider.exec = async (): Promise<SandboxProcess> => {
      const stdinEmitter = new EventEmitter();
      let resolveExitOk!: (code: number) => void;
      const fakeStdin = Object.assign(stdinEmitter, {
        write(chunk: string | Uint8Array) {
          receivedBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
          queueMicrotask(() => stdinEmitter.emit("drain"));
          return false;
        },
        end() {
          resolveExitOk(0);
        },
      });
      return {
        stdin: fakeStdin,
        stdout: null,
        stderr: null,
        exitCode: new Promise<number>((resolve) => {
          resolveExitOk = resolve;
        }),
        kill() {},
      };
    };

    await provider.copyIn(handle, { tarPath: validTar, to: "/workspace" });
    expect(receivedBytes).toBe(128 * 1024);
  });
});
