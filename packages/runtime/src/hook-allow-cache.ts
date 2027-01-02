import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ContinuationPolicyFile } from "./continuation/grants.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

/**
 * Zero-spawn POSIX shell fast-path cache for native PreToolUse hooks.
 *
 * Native harnesses invoke the hook command on every matched tool call. When the
 * operator has no active Scout permission policy (no grants, no custom rules,
 * no auto mode) and the call is a routine read-only Antigravity PreToolUse
 * (`read_file` / `view_file` without `RequestFeedback`), spawning the full CLI
 * runtime on every read adds latency and widens blast radius for zero value.
 *
 * State lives in `<runtimeDirectory>/hooks/allow-cache/`:
 * - `antigravity_allow_until`: `"<expiry_epoch_seconds> <generation_token>\n"`
 * - `antigravity_allow_until.revoked`: instant O(1) revocation marker checked
 *   first by the POSIX shell guard before it reads the expiry window.
 *
 * Every policy mutation touches `.revoked` and rotates the generation token so
 * an in-flight pre-mutation hook response cannot reopen a stale window. Every
 * window is strictly capped at `HOOK_ALLOW_CACHE_MAX_TTL_SECONDS` (300s).
 */

export const HOOK_ALLOW_CACHE_MAX_TTL_SECONDS = 300;
export const HOOK_ALLOW_CACHE_DEFAULT_TTL_SECONDS = 120;

const CACHE_FILENAME = "antigravity_allow_until";
const REVOKED_FILENAME = "antigravity_allow_until.revoked";

export function resolveHookAllowCacheDirectory(): string {
  return join(resolveOpenScoutSupportPaths().runtimeDirectory, "hooks", "allow-cache");
}

/**
 * True only when the operator has no active continuation grants, custom rules,
 * project rules, ceiling, or automatic mode, and no policy file Scout could not
 * read. Older hook clients used this to decide whether to cache a read-only
 * deferral to the harness.
 */
export function isFastPathEligiblePolicy(policy: ContinuationPolicyFile): boolean {
  if (policy.problem !== undefined || policy.ceiling) return false;
  if (policy.grants.length > 0) return false;
  if (policy.defaultMode === "auto") return false;
  if (policy.projectRules && Object.keys(policy.projectRules).length > 0) return false;
  if (policy.permissions) {
    const { allow, ask, deny } = policy.permissions;
    if ((allow && allow.length > 0) || (ask && ask.length > 0) || (deny && deny.length > 0)) return false;
  }
  return true;
}

type CacheState = {
  expirySeconds: number;
  generation: string | null;
};

function cachePath(cacheDir: string): string {
  return join(cacheDir, CACHE_FILENAME);
}

function revokedPath(cacheDir: string): string {
  return join(cacheDir, REVOKED_FILENAME);
}

function newGeneration(): string {
  return randomBytes(8).toString("hex");
}

function readState(cacheDir: string): CacheState {
  try {
    const raw = readFileSync(cachePath(cacheDir), "utf8").trim();
    const parts = raw.split(/\s+/u);
    const expiry = Number(parts[0]);
    const generation = parts[1]?.trim() || null;
    if (!Number.isFinite(expiry) || !generation) return { expirySeconds: 0, generation: null };
    return { expirySeconds: Math.floor(expiry), generation };
  } catch {
    return { expirySeconds: 0, generation: null };
  }
}

function atomicWriteState(cacheDir: string, expirySeconds: number, generation: string): void {
  mkdirSync(cacheDir, { recursive: true });
  const target = cachePath(cacheDir);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${Math.max(0, Math.floor(expirySeconds))} ${generation}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, target);
}

/**
 * Read the current cache generation before sending a hook request to the runtime.
 * If the cache is absent or was previously revoked, initialize a fresh generation
 * with a closed window (`expiry = 0`) and clear the revocation marker so subsequent
 * calls can safely open a new window if eligible.
 */
export function readHookAllowGeneration(cacheDir = resolveHookAllowCacheDirectory()): string | null {
  try {
    const revoked = existsSync(revokedPath(cacheDir));
    const current = readState(cacheDir);
    if (!revoked && current.generation) return current.generation;
    const next = newGeneration();
    atomicWriteState(cacheDir, 0, next);
    try { unlinkSync(revokedPath(cacheDir)); } catch { /* already gone */ }
    return next;
  } catch {
    return null;
  }
}

/**
 * Open a bounded fast-path allow window if and only if the generation has not
 * changed since `generationBefore` and no revocation occurred while the hook
 * request was in flight. Returns true when the window was opened.
 */
export function recordHookAllowWindow(
  input: {
    cacheDir?: string;
    generationBefore: string | null;
    ttlSeconds: number;
    requestedAtSeconds?: number;
  },
): boolean {
  const cacheDir = input.cacheDir ?? resolveHookAllowCacheDirectory();
  if (!input.generationBefore) return false;
  if (!Number.isFinite(input.ttlSeconds) || input.ttlSeconds <= 0) {
    revokeHookAllowCache(cacheDir);
    return false;
  }
  try {
    if (existsSync(revokedPath(cacheDir))) return false;
    const current = readState(cacheDir);
    if (current.generation !== input.generationBefore) return false;
    const clampedTtl = Math.min(input.ttlSeconds, HOOK_ALLOW_CACHE_MAX_TTL_SECONDS);
    const baseSeconds = input.requestedAtSeconds ?? Math.floor(Date.now() / 1_000);
    const expiry = Math.floor(baseSeconds + clampedTtl);
    atomicWriteState(cacheDir, expiry, current.generation);
    return true;
  } catch {
    return false;
  }
}

/**
 * Immediately invalidate any open fast-path window and rotate the generation token.
 * Touching `.revoked` first guarantees every concurrent POSIX shell guard falls
 * through to the full Scout hook immediately.
 */
export function revokeHookAllowCache(cacheDir = resolveHookAllowCacheDirectory()): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(revokedPath(cacheDir), `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
    atomicWriteState(cacheDir, 0, newGeneration());
  } catch {
    // Best-effort: a missing or unwritable directory already fails closed to the full CLI.
  }
}

/**
 * Pure POSIX `/bin/sh` wrapper body for Antigravity's PreToolUse hook.
 *
 * When the cache is absent, expired, or revoked, this immediately `exec`s the
 * Scout CLI with zero extra subshells or `date` forks.
 *
 * When a valid allow window is open, it inspects at most the first 2 KB of stdin
 * and ONLY short-circuits routine read-only `PreToolUse` calls (`read_file` /
 * `view_file`) that contain no backslash escapes, no `RequestFeedback`, and no
 * `BypassSandbox`. Every other event (`PostToolUse`, `Stop`, `ask_question`,
 * writes, commands, escalations) is piped verbatim to the full Scout CLI.
 */
export function antigravityGuardedHookScript(scoutInvocation: string): string {
  return [
    "#!/bin/sh",
    "# Scout's Antigravity session attention hook. `scout hooks remove` takes it out.",
    'cache_dir="${0%/*}/allow-cache"',
    `cache_file="$cache_dir/${CACHE_FILENAME}"`,
    `revoked_file="$cache_dir/${REVOKED_FILENAME}"`,
    'if [ "$cache_dir" != "$0/allow-cache" ] && [ ! -e "$revoked_file" ] && [ -r "$cache_file" ] && read -r allow_until _ < "$cache_file" && [ "$allow_until" -gt 0 ] 2>/dev/null && [ "$(date +%s)" -lt "$allow_until" ]; then',
    '  payload=$(cat)',
    '  if [ "${#payload}" -le 2048 ]; then',
    '    case "$payload" in',
    "      *'\\'*|*RequestFeedback*|*BypassSandbox*) ;;",
    '      *\'"hookEventName":"PreToolUse"\'*|*\'"hookEventName": "PreToolUse"\'*)',
    '        case "$payload" in',
    '          *\'"name":"read_file"\'*|*\'"name": "read_file"\'*|*\'"name":"view_file"\'*|*\'"name": "view_file"\'*)',
    '            printf \'{"decision":"ask"}\\n\'',
    '            exit 0 ;;',
    '        esac ;;',
    '    esac',
    '  fi',
    `  printf '%s' "$payload" | ${scoutInvocation} permission-hook antigravity`,
    '  exit $?',
    'fi',
    `exec ${scoutInvocation} permission-hook antigravity`,
    "",
  ].join("\n");
}
