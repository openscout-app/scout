/**
 * SandboxSessionExecutor: runs a single Scout flight inside a leased sandbox
 * with `copy_in` + `bundle_out` Git handoff, per-lease talk-back forwarding,
 * lease heartbeats, cancellation/deadline enforcement, generation-fenced
 * cleanup, honest `SandboxReceipt` generation, and dirty-volume preservation.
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
import { SandboxLeaseError, SandboxLeaseStore } from "./store.js";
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
  signal?: AbortSignal;
  timeoutMs?: number;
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

function abortReasonString(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return "Sandboxed turn was cancelled or timed out.";
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error(abortReasonString(signal));
  }
}

export async function defaultCaptureBundleInSandbox(
  provider: SandboxProvider,
  handle: SandboxHandle,
  input: { baseCommit: string; branch: string; bundleRemotePath: string },
): Promise<{ hasChanges: boolean }> {
  const gitSafe = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c diff.external=";
  const script = [
    "set -eu",
    // Check status in its own statement so a failing `git status` aborts under `set -eu`.
    `STATUS_OUT="$(${gitSafe} status --porcelain)"`,
    'if [ -n "$STATUS_OUT" ]; then',
    `  ${gitSafe} add -A`,
    `  ${gitSafe} -c user.name="Scout Sandbox" -c user.email="sandbox@openscout.local" commit -m "Scout sandbox checkpoint" >/dev/null`,
    "fi",
    `HEAD_SHA="$(${gitSafe} rev-parse HEAD)"`,
    'if [ "$HEAD_SHA" = "$1" ]; then',
    '  printf "__SCOUT_NO_CHANGES__\\n"',
    "  exit 0",
    "fi",
    // Only move the target branch ref if HEAD is detached or on another branch;
    // Git refuses `git branch -f <branch> HEAD` when `<branch>` is checked out.
    `CURRENT_REF="$(${gitSafe} symbolic-ref -q HEAD || true)"`,
    'if [ "$CURRENT_REF" != "refs/heads/$2" ]; then',
    `  ${gitSafe} branch -f -- "$2" HEAD >/dev/null`,
    "fi",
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
  const out = readOut();
  const hasNoChanges = out.includes("__SCOUT_NO_CHANGES__");
  const hasBundled = out.includes("__SCOUT_BUNDLED__");
  if (hasNoChanges === hasBundled) {
    throw new Error("Sandbox bundle capture returned ambiguous output without an explicit result marker.");
  }
  return { hasChanges: hasBundled };
}

/**
 * Execute one Scout flight inside a leased sandbox provider end-to-end.
 */
export async function executeSandboxedTurn(
  input: ExecuteSandboxedTurnInput,
): Promise<ExecuteSandboxedTurnResult> {
  if (input.provider.id === "host") {
    throw new Error("Non-isolating host provider cannot execute inside SandboxSessionExecutor.");
  }
  const now = input.now ?? (() => Date.now());
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const leaseId = `sbx-${randomUUID().slice(0, 12)}`;
  const sandboxBranch = `scout/${sanitizeSegment(input.agentId)}`;

  const turnAbort = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const onParentAbort = () => {
    turnAbort.abort(input.signal?.reason ?? new Error("Sandboxed turn cancelled."));
  };
  if (input.signal) {
    if (input.signal.aborted) {
      onParentAbort();
    } else {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      turnAbort.abort(new Error(`Sandboxed turn exceeded deadline (${input.timeoutMs}ms).`));
    }, input.timeoutMs);
  }

  throwIfAborted(turnAbort.signal);

  const seed = await prepareSandboxRepoSeed({
    projectRoot: input.projectRoot,
    baseRef: input.baseRef,
    sandboxBranch,
    workspaceInclude: input.config.workspaceInclude,
  });

  // Protect seed and tempBundleDir immediately upon acquisition.
  let tempBundleDir: string | null = null;
  let forwarder: SandboxTalkbackForwarder | null = null;
  let talkbackUrl: string | undefined;
  let talkbackToken: string | undefined;
  let handle: SandboxHandle | null = null;
  let generation = 1;
  let leaseCreated = false;
  let ownedByExecutor = true;
  let launchedExec = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let preserveVolume = false;
  let finalExitCode = 1;
  let finalCaptureError: string | undefined;
  let finalWorkspace = {
    mode: "copy_in" as const,
    baseCommit: seed.baseCommit,
    branch: sandboxBranch,
    resultCommit: undefined as string | undefined,
  };
  let cleanupCompleted = false;

  const claimLeaseTransition = (
    patch: Parameters<SandboxLeaseStore["transition"]>[2],
  ): boolean => {
    if (!input.store || !leaseCreated || !ownedByExecutor) return false;
    try {
      const updated = input.store.transition(leaseId, generation, patch);
      generation = updated.generation;
      return true;
    } catch (error) {
      if (
        error instanceof SandboxLeaseError
        && (error.code === "lease_generation_conflict" || error.code === "lease_revision_conflict")
      ) {
        ownedByExecutor = false;
        return false;
      }
      throw error;
    }
  };

  /**
   * Perform generation-fenced teardown: claim cleanup ownership in SQLite BEFORE
   * touching the provider, never destroy if reclaim took ownership, and record
   * `released` ONLY after confirmed provider destruction.
   */
  const teardownSandbox = async (reason: string): Promise<void> => {
    if (cleanupCompleted) return;
    cleanupCompleted = true;

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    await forwarder?.stop().catch(() => undefined);

    if (!handle) {
      if (input.store && leaseCreated && ownedByExecutor) {
        claimLeaseTransition({
          state: "failed",
          bumpGeneration: true,
          workspace: finalWorkspace,
          error: finalCaptureError ?? reason,
        });
      }
      return;
    }

    if (input.store && leaseCreated) {
      if (!ownedByExecutor) {
        // Reclaim already took ownership of this lease; do not touch provider resources.
        return;
      }
      if (preserveVolume) {
        const claimed = claimLeaseTransition({
          state: "orphaned_with_changes",
          bumpGeneration: true,
          workspace: finalWorkspace,
          error: finalCaptureError ?? "Sandbox preserved for operator review.",
        });
        if (!claimed) return;
        await input.provider.stop(handle, "preserve_dirty").catch(() => undefined);
        return;
      }

      // Claim `reclaiming` BEFORE stopping/destroying so a concurrent reclaimer cannot race us.
      const claimedCleanup = claimLeaseTransition({
        state: "reclaiming",
        bumpGeneration: true,
        workspace: finalWorkspace,
      });
      if (!claimedCleanup) {
        return;
      }

      try {
        await input.provider.stop(handle, reason);
        await input.provider.destroy(handle, { keepVolumes: Boolean(input.config.profileVolume) });
      } catch (cleanupErr) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        claimLeaseTransition({
          state: "failed",
          bumpGeneration: true,
          workspace: finalWorkspace,
          error: `Sandbox teardown failed (retryable): ${msg}`,
        });
        return;
      }

      const terminalState = finalExitCode === 0 && !finalCaptureError && !turnAbort.signal.aborted
        ? "released"
        : "failed";
      claimLeaseTransition({
        state: terminalState,
        bumpGeneration: true,
        workspace: finalWorkspace,
        error:
          finalCaptureError
          ?? (turnAbort.signal.aborted
            ? abortReasonString(turnAbort.signal)
            : finalExitCode !== 0
              ? `Sandboxed command exited with code ${finalExitCode}.`
              : null),
      });
      return;
    }

    // Store-less execution path.
    await input.provider.stop(handle, preserveVolume ? "preserve_dirty" : reason).catch(() => undefined);
    if (!preserveVolume) {
      await input.provider.destroy(handle, { keepVolumes: Boolean(input.config.profileVolume) }).catch(() => undefined);
    }
  };

  try {
    throwIfAborted(turnAbort.signal);
    const exposures = [...new Set([...(input.exposures ?? []), ...seed.exposures])];
    const harnessHomeHostDir = input.harnessHomeRootDir
      ? join(input.harnessHomeRootDir, leaseId, "harness-home")
      : undefined;
    if (harnessHomeHostDir) {
      await mkdir(harnessHomeHostDir, { recursive: true, mode: 0o700 });
    }
    tempBundleDir = await mkdtemp(join(tmpdir(), "scout-sbx-out-"));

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

    throwIfAborted(turnAbort.signal);
    handle = await input.provider.create(spec);
    if (input.store) {
      if (!claimLeaseTransition({
        state: "ready",
        bumpGeneration: true,
        context: handle.context,
        resourceId: handle.resourceId,
        networkId: handle.networkId,
        sidecarResourceId: handle.sidecarResourceId,
        image: handle.image,
      })) {
        throw new Error(`Lost ownership of sandbox lease ${leaseId} during provisioning.`);
      }
    }

    throwIfAborted(turnAbort.signal);
    await input.provider.copyIn(handle, { tarPath: seed.tarPath, to: "/workspace" });

    if (input.store) {
      if (!claimLeaseTransition({
        state: "running",
        bumpGeneration: true,
        lastHeartbeatAt: now(),
      })) {
        throw new Error(`Lost ownership of sandbox lease ${leaseId} before execution.`);
      }

      const intervalMs = input.heartbeatIntervalMs ?? 30_000;
      heartbeatTimer = setInterval(() => {
        if (!ownedByExecutor) return;
        try {
          input.store?.heartbeat(leaseId, generation, now());
        } catch (err) {
          if (
            err instanceof SandboxLeaseError
            && (err.code === "lease_generation_conflict" || err.code === "lease_not_heartbeatable")
          ) {
            ownedByExecutor = false;
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
          }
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

    throwIfAborted(turnAbort.signal);
    launchedExec = true;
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

    const onExecAbort = () => {
      proc.kill("SIGKILL");
      if (handle && ownedByExecutor) {
        void input.provider.stop(handle, "aborted").catch(() => undefined);
      }
    };
    if (turnAbort.signal.aborted) {
      onExecAbort();
    } else {
      turnAbort.signal.addEventListener("abort", onExecAbort, { once: true });
    }

    const readStdout = attachCollector(proc.stdout, maxOutputBytes);
    const readStderr = attachCollector(proc.stderr, maxOutputBytes);
    const exitCode = await proc.exitCode;
    turnAbort.signal.removeEventListener("abort", onExecAbort);
    finalExitCode = exitCode;
    const stdout = readStdout();
    const stderr = readStderr();

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    if (turnAbort.signal.aborted) {
      preserveVolume = true;
      finalCaptureError = abortReasonString(turnAbort.signal);
      await teardownSandbox("aborted");
      return {
        ok: false,
        exitCode,
        stdout,
        stderr,
        receipt: {
          leaseId,
          provider: input.provider.id,
          profile: input.profile,
          declared: handle.declared,
          ...(handle.image ? { image: handle.image } : {}),
          workspace: finalWorkspace,
          outcome: "failed",
          exposures,
        },
        error: finalCaptureError,
      };
    }

    if (input.store) {
      if (!claimLeaseTransition({ state: "capturing", bumpGeneration: true })) {
        // Reclaim took ownership; do not capture or destroy.
        return {
          ok: false,
          exitCode,
          stdout,
          stderr,
          receipt: {
            leaseId,
            provider: input.provider.id,
            profile: input.profile,
            declared: handle.declared,
            ...(handle.image ? { image: handle.image } : {}),
            workspace: finalWorkspace,
            outcome: "failed",
            exposures,
          },
          error: `Lost ownership of sandbox lease ${leaseId} before capture.`,
        };
      }
    }

    // Attempt bundle capture even if the harness exited non-zero so partial commits
    // are never silently destroyed.
    const bundleRemotePath = `/tmp/scout-result-${leaseId}.bundle`;
    const localBundlePath = join(tempBundleDir, "result.bundle");
    let flaggedPaths: string[] | undefined;
    let outcome: SandboxReceipt["outcome"] = "no_changes";

    try {
      throwIfAborted(turnAbort.signal);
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
        throwIfAborted(turnAbort.signal);
        const copyReceipt = await input.provider.copyOut(handle, {
          from: bundleRemotePath,
          toHostPath: localBundlePath,
          maxBytes: SANDBOX_DEFAULTS.maxBundleBytes,
        });
        if (!copyReceipt.ok) {
          throw new Error(copyReceipt.error ?? "Failed to copy bundle out of sandbox.");
        }
        throwIfAborted(turnAbort.signal);
        const admitted = await admitSandboxBundle({
          projectRoot: input.projectRoot,
          bundlePath: localBundlePath,
          leaseId,
          agentId: input.agentId,
          baseCommit: seed.baseCommit,
          expectedSourceBranch: sandboxBranch,
        });
        finalWorkspace = {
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
      finalCaptureError = error instanceof Error ? error.message : String(error);
    }

    await teardownSandbox(preserveVolume ? "capture_failed" : "turn_complete");

    const receipt: SandboxReceipt = {
      leaseId,
      provider: input.provider.id,
      profile: input.profile,
      declared: handle.declared,
      ...(handle.image ? { image: handle.image } : {}),
      workspace: finalWorkspace,
      outcome: exitCode !== 0 && outcome === "no_changes" ? "failed" : outcome,
      exposures,
      ...(flaggedPaths ? { flaggedPaths } : {}),
    };

    const ok = exitCode === 0 && !finalCaptureError;
    return {
      ok,
      exitCode,
      stdout,
      stderr,
      receipt,
      ...(finalCaptureError
        ? { error: finalCaptureError }
        : exitCode !== 0
          ? { error: `Sandboxed command exited with code ${exitCode}.` }
          : {}),
    };
  } catch (error) {
    // Preserve unknown/possibly dirty work after exec has launched.
    if (launchedExec) {
      preserveVolume = true;
    }
    finalCaptureError = error instanceof Error ? error.message : String(error);
    await teardownSandbox("execution_error");
    throw error;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (input.signal) {
      input.signal.removeEventListener("abort", onParentAbort);
    }
    await teardownSandbox("finally_cleanup").catch(() => undefined);
    await seed.cleanup();
    if (tempBundleDir) {
      await rm(tempBundleDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
