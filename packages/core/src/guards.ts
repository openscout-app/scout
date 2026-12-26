// @openscout/core — Tighten-only, fail-closed delivery guards.

import { resolve as resolvePath } from "node:path";
import type {
  DeliveryGuard,
  GuardContext,
  GuardDecision,
  SandboxProfile,
  SessionPolicy,
} from "./types.js";

const SANDBOX_RANK: Readonly<Record<SandboxProfile, number>> = {
  "read-only": 3,
  "workspace-write": 2,
  "danger-full-access": 1,
};

export function isValidSandboxProfile(value: unknown): value is SandboxProfile {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

/**
 * Compute effective policy by tightening only.
 * A per-request override may NEVER weaken a session's sandbox, turn limit, cost cap,
 * or allowed paths, and unknown sandbox strings fail closed.
 */
export function mergeTightenOnlyPolicy(
  base: SessionPolicy,
  override?: Partial<SessionPolicy>,
): { readonly ok: true; readonly policy: SessionPolicy } | { readonly ok: false; readonly reason: string } {
  if (base.sandbox !== undefined && !isValidSandboxProfile(base.sandbox)) {
    return { ok: false, reason: `Unknown session sandbox profile "${String(base.sandbox)}"` };
  }
  if (override?.sandbox !== undefined && !isValidSandboxProfile(override.sandbox)) {
    return { ok: false, reason: `Unknown request sandbox profile "${String(override.sandbox)}"` };
  }

  let sandbox: SandboxProfile | undefined = base.sandbox;
  if (override?.sandbox) {
    if (!base.sandbox) {
      sandbox = override.sandbox;
    } else if (SANDBOX_RANK[override.sandbox] < SANDBOX_RANK[base.sandbox]) {
      return {
        ok: false,
        reason: `Request sandbox "${override.sandbox}" cannot weaken session sandbox "${base.sandbox}"`,
      };
    } else {
      sandbox = override.sandbox;
    }
  }

  let allowedPaths = base.allowedPaths;
  if (override?.allowedPaths) {
    if (!base.allowedPaths) {
      allowedPaths = override.allowedPaths;
    } else {
      // Intersection: every requested path must lie within at least one base allowed path.
      const baseResolved = base.allowedPaths.map((p) => resolvePath(p));
      for (const candidate of override.allowedPaths) {
        const resolved = resolvePath(candidate);
        const inside = baseResolved.some((root) => resolved === root || resolved.startsWith(`${root}/`));
        if (!inside) {
          return {
            ok: false,
            reason: `Requested allowedPath "${candidate}" escapes session allowedPaths`,
          };
        }
      }
      allowedPaths = override.allowedPaths;
    }
  }

  let maxTurns = base.maxTurns;
  if (override?.maxTurns !== undefined) {
    if (override.maxTurns < 1) {
      return { ok: false, reason: "maxTurns must be >= 1" };
    }
    maxTurns = maxTurns === undefined ? override.maxTurns : Math.min(maxTurns, override.maxTurns);
  }

  let maxCostUsd = base.maxCostUsd;
  if (override?.maxCostUsd !== undefined) {
    if (override.maxCostUsd < 0) {
      return { ok: false, reason: "maxCostUsd must be >= 0" };
    }
    maxCostUsd = maxCostUsd === undefined ? override.maxCostUsd : Math.min(maxCostUsd, override.maxCostUsd);
  }

  // Request cannot turn ON autoApproveTools if session explicitly disabled it.
  let autoApproveTools = base.autoApproveTools;
  if (override?.autoApproveTools !== undefined) {
    if (base.autoApproveTools === false && override.autoApproveTools === true) {
      return { ok: false, reason: "Request cannot enable autoApproveTools when session policy disables it" };
    }
    autoApproveTools = override.autoApproveTools;
  }

  return {
    ok: true,
    policy: {
      sandbox,
      allowedPaths,
      maxTurns,
      maxCostUsd,
      autoApproveTools,
    },
  };
}

export class SandboxPolicyGuard implements DeliveryGuard {
  readonly id = "core.sandbox-policy";
  readonly priority = 10;

  async check(ctx: GuardContext): Promise<GuardDecision> {
    const policy = ctx.effectivePolicy;
    if (policy.sandbox !== undefined && !isValidSandboxProfile(policy.sandbox)) {
      return {
        allow: false,
        code: "policy_denied",
        message: `Unrecognized sandbox profile "${String(policy.sandbox)}"; failing closed.`,
      };
    }

    if (policy.allowedPaths && policy.allowedPaths.length > 0 && ctx.session.projectDir) {
      const targetDir = resolvePath(ctx.session.projectDir);
      const allowed = policy.allowedPaths.some((root) => {
        const resolvedRoot = resolvePath(root);
        return targetDir === resolvedRoot || targetDir.startsWith(`${resolvedRoot}/`);
      });
      if (!allowed) {
        return {
          allow: false,
          code: "policy_denied",
          message: `Session directory "${ctx.session.projectDir}" is outside allowed policy paths.`,
          details: { projectDir: ctx.session.projectDir, allowedPaths: policy.allowedPaths },
        };
      }
    }

    return {
      allow: true,
      constraints: {
        sandbox: policy.sandbox,
        allowedPaths: policy.allowedPaths,
        autoApproveTools: policy.autoApproveTools,
      },
    };
  }
}

export class ActivityGuard implements DeliveryGuard {
  readonly id = "core.activity-guard";
  readonly priority = 20;

  async check(ctx: GuardContext): Promise<GuardDecision> {
    const handle = ctx.handle;
    if (!handle) {
      return { allow: true };
    }
    const mode = ctx.request.mode;
    if (mode === "fork" || mode === "new") {
      return { allow: true };
    }

    if (handle.activity === "waiting") {
      if (mode === "draft") return { allow: true };
      return {
        allow: false,
        code: "session_waiting",
        message: `Session is waiting for a user decision on ${handle.location}, so nothing was sent.`,
        details: { location: handle.location, adapterId: handle.adapterId },
      };
    }

    if (handle.activity === "unknown") {
      // Fail closed on submit/steer/queue when surface activity cannot be verified.
      if (mode === "draft") return { allow: true };
      return {
        allow: false,
        code: "activity_unknown",
        message: `Cannot verify whether surface ${handle.location} is idle or busy, so nothing was sent.`,
        details: { location: handle.location, adapterId: handle.adapterId },
      };
    }

    if (handle.activity === "busy") {
      if (mode === "steer" && ctx.adapter.capabilities.canSteer) {
        return { allow: true };
      }
      if (mode === "queue" && ctx.adapter.capabilities.canQueue) {
        return { allow: true };
      }
      if (mode === "draft" && ctx.adapter.capabilities.canDraft) {
        return { allow: true };
      }
      return {
        allow: false,
        code: "session_busy",
        message: `Session is busy on ${handle.location}, and mode "${mode}" cannot interrupt or steer an active turn.`,
        details: { location: handle.location, adapterId: handle.adapterId, mode },
      };
    }

    return { allow: true };
  }
}
