// @openscout/adapters — Read-only HarnessDiskResolver.
// Discovers native sessions on disk ONLY when concrete disk/live evidence exists (confidence === "verified").
// Strictly read-only: NEVER writes to SQLite during resolve/inspect!

import {
  extractTargetHost,
  isLocalHost,
  parseHostQualifiedId,
  type HarnessIdentity,
  type Registry,
  type ResolveOutcome,
  type Session,
  type SessionResolver,
  type SessionResolverContext,
  type SessionTarget,
} from "@openscout/core";

export class HarnessDiskResolver implements SessionResolver {
  readonly id = "adapters.disk";
  readonly priority = 30;

  constructor(private readonly registry: Registry) {}

  async resolve(target: SessionTarget, ctx: SessionResolverContext): Promise<ResolveOutcome | null> {
    if (target.kind !== "native") return null;

    const explicitHost = extractTargetHost(target);
    if (!isLocalHost(explicitHost, ctx)) return null;

    const { baseId } = parseHostQualifiedId(target.id);
    const now = Date.now();
    const probeSession: Session = {
      id: "",
      authorityNode: ctx.localNodeId,
      harness: target.harness ?? "",
      nativeId: baseId,
      nativeHome: null,
      forkedFrom: null,
      agentId: null,
      projectDir: "",
      status: "idle",
      policy: {},
      requestedRuntime: {},
      observedRuntime: {},
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };

    const providers = target.harness
      ? (() => {
          const p = this.registry.getProvider(target.harness);
          return p ? [p] : [];
        })()
      : this.registry.getAllProviders();

    const verified: HarnessIdentity[] = [];
    for (const provider of providers) {
      const id = await provider.identify(probeSession);
      // CRITICAL: require real on-disk or live-process evidence (`confidence === "verified"`),
      // so inspecting a nonexistent ID NEVER fabricates a phantom session!
      if (id && id.confidence === "verified") {
        verified.push(id);
      }
    }

    if (verified.length === 0) return null;
    if (verified.length > 1) {
      return {
        status: "ambiguous",
        candidates: verified.map((v) => ({
          ...probeSession,
          harness: v.harness,
          nativeId: v.nativeId ?? baseId,
        })),
        reason: `Native session "${baseId}" exists on disk in multiple harnesses (${verified.map((v) => v.harness).join(", ")})`,
      };
    }

    const match = verified[0]!;
    const discoveredCwd =
      (match.runtimeHints?.transcriptCwd as string | undefined)
      ?? (match.runtimeHints?.rolloutCwd as string | undefined)
      ?? process.cwd();

    return {
      status: "resolved",
      resolved: {
        session: {
          ...probeSession,
          harness: match.harness,
          nativeId: match.nativeId ?? baseId,
          nativeHome: match.nativeHome,
          projectDir: discoveredCwd,
        },
        matchedBy: `disk.${match.harness}`,
        isRemote: false,
        isNew: true,
        candidateNativeId: match.nativeId ?? baseId,
        candidateHarness: match.harness,
        candidateProjectDir: discoveredCwd,
      },
    };
  }
}
