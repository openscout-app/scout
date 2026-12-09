/**
 * SandboxSessionExecutor: runs a single Scout flight inside a leased sandbox
 * with `copy_in` + `bundle_out` Git handoff, per-lease talk-back forwarding,
 * lease heartbeats, honest `SandboxReceipt` generation, and dirty-volume
 * preservation on capture failure.
 */

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SANDBOX_DEFAULTS,
  type SandboxHandle,
  type SandboxProfileConfig,
  type SandboxProvider,
  type SandboxReceipt,
} from "@openscout/protocol";
import { createDefaultSandboxLease } from "./manager.js";
import { SandboxLeaseStore } from "./store.js";
import {
  SandboxTalkbackForwarder,
  type TalkbackMintCredential,
  type TalkbackUpstreamForwarder,
} from "./talkback.js";
import { admitSandboxBundle, prepareSandboxRepoSeed } from "./workspace.js";

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export type SandboxTurnCommandBuilder = (input: {
  leaseId: string;
  branch: string;
  prompt: string;
  harness?: string;
  model?: string;
  talkbackUrl?: string;
  talkbackToken?: string;
}) => { command: string[]; env?: Record<string, string>; cwd?: string };

export type ExecuteSandboxedTurnInput = {
  ownerNodeId: string;
  provider: SandboxProvider;
  profile: string;
  config: SandboxProfileConfig;
  projectRoot: string;
  agentId: string;
  invocationId: string;
  flightId: string;
  conversationId?: string;
  prompt: string;
  baseRef?: string;
  harness?: string;
  model?: string;
  exposures?: string[];
  harnessHomeRootDir?: string;
  store?: SandboxLeaseStore;
  mintCredential?: TalkbackMintCredential;
  forwardTalkback?: TalkbackUpstreamForwarder;
  buildCommand: SandboxTurnCommandBuilder;
  /** Override bundle capture command inside the sandbox (defaults to git add/commit/bundle). */
  captureBundleInSandbox?: (handle: SandboxHandle, input: {
    baseCommit: string;
    branch: string;
    bundleRemotePath: string;
  }) => Promise<{ hasChanges: boolean }>;
  heartbeatIntervalMs?: number;
  maxOutputBytes?: number;
  now?: () => number;
};

export type ExecuteSandboxedTurnResult = {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  receipt: SandboxReceipt;
  error?: string;
};

function attachCollector(
  stream: { on(event: "data", cb: (chunk: Uint8Array | string) => void): unknown } | null,
  maxBytes = DEFAULT_MAX_OUTPUT_BYTES,
): () => string {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  stream?.on("data", (chunk) => {
    if (truncated) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    const remaining = maxBytes - total;
    if (buf.byteLength <= remaining) {
      chunks.push(buf);
      total += buf.byteLength;
    } else {
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
      }
      truncated = true;
    }
  });
  return () => {
    const text = Buffer.concat(chunks).toString("utf8");
    return truncated ? `${text}\n[output truncated at ${maxBytes} bytes]` : text;
  };
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
}

async function defaultCaptureBundleInSandbox(
  provider: SandboxProvider,
  handle: SandboxHandle,
  input: { baseCommit: string; branch: string; bundleRemotePath: string },
): Promise<{ hasChanges: boolean }> {
  const gitSafe = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c diff.external=";
  const script = [
    "set -eu",
    "cd /workspace",
    `if [ -n "$(${gitSafe} status --porcelain)" ]; then`,
    `  ${gitSafe} add -A`,
    `  ${gitSafe} -c user.name="Scout Sandbox" -c user.email="sandbox@openscout.local" commit -m "Scout sandbox checkpoint" >/dev/null`,
    "fi",
    `HEAD_SHA="$(${gitSafe} rev-parse HEAD)"`,
    'if [ "$HEAD_SHA" = "$1" ]; then',
    '  printf "__SCOUT_NO_CHANGES__\\n"',
    "  exit 0",
    "fi",
    // Ensure target branch ref points to HEAD if the agent detached HEAD or switched branches.
    `${gitSafe} branch -f -- "$2" HEAD >/dev/null`,
    'mkdir -p -- "$(dirname "$3")"',
    `${gitSafe} bundle create "$3" "$1..refs/heads/$2" >/dev/null`,
    'printf "__SCOUT_BUNDLED__\\n"',
  ].join("\n");

  const proc = await provider.exec(handle, {
    command: ["sh", "-c", script, "--", input.baseCommit, input.branch, input.bundleRemotePath],
    cwd: "/workspace",
    stdin: "ignore",
  });
  const readOut = attachCollector(proc.stdout, 64 * 1024);
  const readErr = attachCollector(proc.stderr, 64 * 1024);
  const code = await proc.exitCode;
  if (code !== 0) {
    throw new Error(`Sandbox bundle capture failed (exit ${code}): ${readErr().trim()}`);
  }
  return { hasChanges: readOut().includes("__SCOUT_BUNDLED__") };
}

/**
 * Execute one Scout flight inside a leased sandbox provider end-to-end.
 */
export async function executeSandboxedTurn(
  input: ExecuteSandboxedTurnInput,
): Promise<ExecuteSandboxedTurnResult> {
  const now = input.now ?? (() => Date.now());
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const leaseId = `sbx-${randomUUID().slice(0, 12)}`;
  const sandboxBranch = `scout/${sanitizeSegment(input.agentId)}`;
  const seed = await prepareSandboxRepoSeed({
    projectRoot: input.projectRoot,
    baseRef: input.baseRef,
    sandboxBranch,
    workspaceInclude: input.config.workspaceInclude,
  });

  const exposures = [...new Set([...(input.exposures ?? []), ...seed.exposures])];
  const harnessHomeHostDir = input.harnessHomeRootDir
    ? join(input.harnessHomeRootDir, leaseId, "harness-home")
    : undefined;
  if (harnessHomeHostDir) {
    await mkdir(harnessHomeHostDir, { recursive: true, mode: 0o700 });
  }

  let forwarder: SandboxTalkbackForwarder | null = null;
  let talkbackUrl: string | undefined;
  let talkbackToken: string | undefined;
  let handle: SandboxHandle | null = null;
  let generation = 1;
  let leaseCreated = false;
  let leaseFinalized = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let preserveVolume = false;
  const tempBundleDir = await mkdtemp(join(tmpdir(), "scout-sbx-out-"));

  try {
    if (input.mintCredential && input.forwardTalkback) {
      forwarder = new SandboxTalkbackForwarder({
        leaseId,
        flightId: input.flightId,
        invocationId: input.invocationId,
        conversationId: input.conversationId,
        allowOutboundAsks: input.config.allowOutboundAsks === true,
        mintCredential: input.mintCredential,
        forward: input.forwardTalkback,
        now,
      });
      const started = await forwarder.start();
      talkbackUrl = started.url;
      talkbackToken = started.sessionToken;
    }

    const spec = {
      leaseId,
      ownerNodeId: input.ownerNodeId,
      generation,
      profile: input.profile,
      config: input.config,
      harnessHomeHostDir,
      talkbackUrl,
      exposures,
    };

    const previewCaps = await input.provider.describe(spec);
    if (input.store) {
      const lease = createDefaultSandboxLease({
        leaseId,
        provider: input.provider.id,
        profile: input.profile,
        ownerNodeId: input.ownerNodeId,
        declared: previewCaps,
        baseCommit: seed.baseCommit,
        branch: sandboxBranch,
        config: input.config,
        now: now(),
      });
      lease.invocationId = input.invocationId;
      lease.flightId = input.flightId;
      lease.state = "provisioning";
      input.store.create(lease);
      leaseCreated = true;
    }

    handle = await input.provider.create(spec);
    if (input.store) {
      const ready = input.store.transition(leaseId, generation, {
        state: "ready",
        bumpGeneration: true,
        context: handle.context,
        resourceId: handle.resourceId,
        networkId: handle.networkId,
        sidecarResourceId: handle.sidecarResourceId,
        image: handle.image,
      });
      generation = ready.generation;
    }

    await input.provider.copyIn(handle, { tarPath: seed.tarPath, to: "/workspace" });

    if (input.store) {
      const running = input.store.transition(leaseId, generation, {
        state: "running",
        bumpGeneration: true,
        lastHeartbeatAt: now(),
      });
      generation = running.generation;

      const intervalMs = input.heartbeatIntervalMs ?? 30_000;
      heartbeatTimer = setInterval(() => {
        try {
          input.store?.heartbeat(leaseId, generation, now());
        } catch {
          // Ignore heartbeat races once lease transitions to capturing/released.
        }
      }, intervalMs);
    }

    const built = input.buildCommand({
      leaseId,
      branch: sandboxBranch,
      prompt: input.prompt,
      harness: input.harness,
      model: input.model,
      talkbackUrl,
      talkbackToken,
    });

    const talkbackHost = talkbackUrl ? new URL(talkbackUrl).hostname : undefined;
    const existingNoProxy = built.env?.NO_PROXY ?? built.env?.no_proxy;
    const mergedNoProxy = talkbackHost
      ? [existingNoProxy, talkbackHost, "127.0.0.1", "localhost"].filter(Boolean).join(",")
      : existingNoProxy;

    const proc = await input.provider.exec(handle, {
      command: built.command,
      cwd: built.cwd ?? "/workspace",
      env: {
        ...(built.env ?? {}),
        ...(talkbackUrl ? { OPENSCOUT_TALKBACK_URL: talkbackUrl } : {}),
        ...(talkbackToken ? { OPENSCOUT_TALKBACK_TOKEN: talkbackToken } : {}),
        ...(mergedNoProxy ? { NO_PROXY: mergedNoProxy, no_proxy: mergedNoProxy } : {}),
      },
      stdin: "ignore",
    });

    const readStdout = attachCollector(proc.stdout, maxOutputBytes);
    const readStderr = attachCollector(proc.stderr, maxOutputBytes);
    const exitCode = await proc.exitCode;
    const stdout = readStdout();
    const stderr = readStderr();

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    if (input.store) {
      const capturing = input.store.transition(leaseId, generation, {
        state: "capturing",
        bumpGeneration: true,
      });
      generation = capturing.generation;
    }

    // Attempt bundle capture even if the harness exited non-zero so partial commits
    // are never silently destroyed.
    const bundleRemotePath = `/tmp/scout-result-${leaseId}.bundle`;
    const localBundlePath = join(tempBundleDir, "result.bundle");
    let receiptWorkspace = {
      mode: "copy_in" as const,
      baseCommit: seed.baseCommit,
      branch: sandboxBranch,
      resultCommit: undefined as string | undefined,
    };
    let flaggedPaths: string[] | undefined;
    let outcome: SandboxReceipt["outcome"] = "no_changes";
    let captureError: string | undefined;

    try {
      const captureFn = input.captureBundleInSandbox
        ? (h: SandboxHandle, arg: { baseCommit: string; branch: string; bundleRemotePath: string }) =>
            input.captureBundleInSandbox!(h, arg)
        : (h: SandboxHandle, arg: { baseCommit: string; branch: string; bundleRemotePath: string }) =>
            defaultCaptureBundleInSandbox(input.provider, h, arg);

      const captured = await captureFn(handle, {
        baseCommit: seed.baseCommit,
        branch: sandboxBranch,
        bundleRemotePath,
      });

      if (captured.hasChanges) {
        const copyReceipt = await input.provider.copyOut(handle, {
          from: bundleRemotePath,
          toHostPath: localBundlePath,
          maxBytes: SANDBOX_DEFAULTS.maxBundleBytes,
        });
        if (!copyReceipt.ok) {
          throw new Error(copyReceipt.error ?? "Failed to copy bundle out of sandbox.");
        }
        const admitted = await admitSandboxBundle({
          projectRoot: input.projectRoot,
          bundlePath: localBundlePath,
          leaseId,
          agentId: input.agentId,
          baseCommit: seed.baseCommit,
          expectedSourceBranch: sandboxBranch,
        });
        receiptWorkspace = {
          mode: "copy_in",
          baseCommit: admitted.baseCommit,
          branch: admitted.resultBranch,
          resultCommit: admitted.resultCommit,
        };
        if (admitted.flaggedPaths.length > 0) {
          flaggedPaths = admitted.flaggedPaths;
        }
        outcome = "captured";
      }
    } catch (error) {
      preserveVolume = true;
      outcome = "failed";
      captureError = error instanceof Error ? error.message : String(error);
    }

    if (input.store) {
      const finalState = preserveVolume
        ? "orphaned_with_changes"
        : exitCode === 0
          ? "released"
          : "failed";
      const finalLease = input.store.transition(leaseId, generation, {
        state: finalState,
        bumpGeneration: true,
        workspace: receiptWorkspace,
        error: captureError ?? (exitCode !== 0 ? `Sandboxed command exited with code ${exitCode}.` : null),
      });
      generation = finalLease.generation;
      leaseFinalized = true;
    }

    const receipt: SandboxReceipt = {
      leaseId,
      provider: input.provider.id,
      profile: input.profile,
      declared: handle.declared,
      ...(handle.image ? { image: handle.image } : {}),
      workspace: receiptWorkspace,
      outcome: exitCode !== 0 && outcome === "no_changes" ? "failed" : outcome,
      exposures,
      ...(flaggedPaths ? { flaggedPaths } : {}),
    };

    const ok = exitCode === 0 && !captureError;
    return {
      ok,
      exitCode,
      stdout,
      stderr,
      receipt,
      ...(captureError ? { error: captureError } : exitCode !== 0 ? { error: `Sandboxed command exited with code ${exitCode}.` } : {}),
    };
  } catch (error) {
    if (input.store && leaseCreated && !leaseFinalized) {
      try {
        input.store.transition(leaseId, generation, {
          state: "failed",
          bumpGeneration: true,
          error: error instanceof Error ? error.message : String(error),
        });
        leaseFinalized = true;
      } catch {
        // Ignore secondary transition failure when unwinding an error.
      }
    }
    throw error;
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    await forwarder?.stop().catch(() => undefined);
    if (handle) {
      await input.provider.stop(handle, preserveVolume ? "capture_failed" : "turn_complete").catch(() => undefined);
      if (!preserveVolume) {
        await input.provider.destroy(handle, { keepVolumes: Boolean(input.config.profileVolume) }).catch(() => undefined);
      }
    }
    await seed.cleanup();
    await rm(tempBundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
