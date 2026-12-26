// @openscout/adapters — Generic golden-base specialist resolver.
// Zero hardcoded specialist names: discovers any `<agentsDir>/<name>/base-session.json`
// (default `~/.agents`, overridable via OPENSCOUT_GLOBAL_AGENTS_DIR) and resolves agent targets
// into an immutable fork-only parent session (with optional SHA-256 transcript integrity check).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isLocalHost,
  parseHostQualifiedId,
  type ResolveOutcome,
  type SessionResolver,
  type SessionResolverContext,
  type SessionTarget,
} from "@openscout/core";

const SAFE_PROFILE_NAME = /^[a-zA-Z0-9._-]+$/u;

export interface GoldenBaseManifest {
  readonly agent?: string;
  readonly baseVersion?: string;
  readonly harness: string;
  readonly model?: string;
  readonly cwd: string;
  readonly nativeSessionId: string;
  readonly transcriptSha256?: string;
}

export interface GoldenBaseSessionResolverOptions {
  /** Directory containing `<name>/base-session.json`. Defaults to OPENSCOUT_GLOBAL_AGENTS_DIR or `~/.agents`. */
  readonly agentsDir?: string;
  /** Override Claude config directory used when verifying optional transcriptSha256. */
  readonly claudeDir?: string;
}

function claudeTranscriptPathFor(cwd: string, nativeSessionId: string, claudeDir?: string): string {
  const root = claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return join(root, "projects", slug, `${nativeSessionId}.jsonl`);
}

export class GoldenBaseSessionResolver implements SessionResolver {
  readonly id = "adapters.golden-base";
  readonly priority = 25;

  private readonly agentsDir?: string;
  private readonly claudeDir?: string;

  constructor(options: GoldenBaseSessionResolverOptions = {}) {
    this.agentsDir = options.agentsDir;
    this.claudeDir = options.claudeDir;
  }

  private resolveAgentsDir(): string {
    return this.agentsDir ?? process.env.OPENSCOUT_GLOBAL_AGENTS_DIR ?? join(homedir(), ".agents");
  }

  async resolve(target: SessionTarget, ctx: SessionResolverContext): Promise<ResolveOutcome | null> {
    if (target.kind !== "agent") return null;

    const { baseId, host } = parseHostQualifiedId(target.id);
    const effectiveHost = target.host ?? host;
    if (!isLocalHost(effectiveHost, ctx)) return null;
    if (!SAFE_PROFILE_NAME.test(baseId) || baseId === "." || baseId === "..") return null;

    const manifestPath = join(this.resolveAgentsDir(), baseId, "base-session.json");
    if (!existsSync(manifestPath)) return null;

    let parsed: Partial<GoldenBaseManifest>;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<GoldenBaseManifest>;
    } catch {
      return {
        status: "not_found",
        reason: `Specialist "${baseId}" has an unreadable base-session.json at ${manifestPath}.`,
      };
    }

    const harness = typeof parsed.harness === "string" ? parsed.harness.trim() : "";
    const nativeSessionId = typeof parsed.nativeSessionId === "string" ? parsed.nativeSessionId.trim() : "";
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd.trim() : "";
    if (!harness || !nativeSessionId || !cwd) {
      return {
        status: "not_found",
        reason: `Specialist "${baseId}" base-session.json is missing harness, nativeSessionId, or cwd.`,
      };
    }

    // Fail closed if base-session.json pins a transcriptSha256 and the transcript on disk drifted.
    if (typeof parsed.transcriptSha256 === "string" && parsed.transcriptSha256.trim()) {
      const transcriptPath = claudeTranscriptPathFor(cwd, nativeSessionId, this.claudeDir);
      if (!existsSync(transcriptPath)) {
        return {
          status: "not_found",
          reason: `Golden base transcript for "${baseId}" is missing at ${transcriptPath}.`,
        };
      }
      const actualSha = createHash("sha256").update(readFileSync(transcriptPath)).digest("hex");
      if (actualSha !== parsed.transcriptSha256.trim()) {
        return {
          status: "not_found",
          reason: `Golden base transcript SHA-256 mismatch for "${baseId}" (expected ${parsed.transcriptSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`,
        };
      }
    }

    const now = Date.now();
    return {
      status: "resolved",
      resolved: {
        session: {
          id: "",
          authorityNode: ctx.localNodeId,
          harness,
          nativeId: nativeSessionId,
          nativeHome: null,
          forkedFrom: null,
          agentId: baseId,
          projectDir: cwd,
          status: "idle",
          policy: { sandbox: "workspace-write" },
          requestedRuntime: typeof parsed.model === "string" && parsed.model.trim() ? { model: parsed.model.trim() } : {},
          observedRuntime: {},
          metadata: {
            forceFork: true,
            goldenBase: true,
            goldenBaseAgent: baseId,
            goldenBaseVersion: typeof parsed.baseVersion === "string" ? parsed.baseVersion : "v1",
            goldenBaseNativeId: nativeSessionId,
          },
          createdAt: now,
          updatedAt: now,
        },
        matchedBy: "adapters.golden_base",
        isRemote: false,
        isNew: false,
      },
    };
  }
}
