// @openscout/core — Core SessionResolvers (read-only! Never insert phantom rows during resolution).

import type { ScoutStore } from "./store.js";
import type {
  ResolveOutcome,
  Session,
  SessionResolver,
  SessionResolverContext,
  SessionTarget,
} from "./types.js";

export function parseHostQualifiedId(raw: string): { readonly baseId: string; readonly host?: string } {
  const idx = raw.lastIndexOf("@");
  if (idx <= 0 || idx === raw.length - 1) return { baseId: raw };
  return {
    baseId: raw.slice(0, idx),
    host: raw.slice(idx + 1),
  };
}

export function isLocalHost(host: string | undefined, ctx: SessionResolverContext): boolean {
  if (!host) return true;
  if (host === ctx.localNodeId || host === "local" || host === "localhost") return true;
  return ctx.localAliases.includes(host);
}

/**
 * Resolves local sessions, native IDs, agents, and project targets from ScoutStore.
 * Strictly READ-ONLY: returns ephemeral candidate sessions for brand-new targets;
 * the pipeline only persists them when actually dispatching.
 *
 * Explicitly yields (returns null) when a target names a remote host so
 * MeshSessionResolver owns remote resolution without priority shadowing.
 */
export class StoreSessionResolver implements SessionResolver {
  readonly id = "core.store";
  readonly priority = 10;

  constructor(private readonly store: ScoutStore) {}

  async resolve(target: SessionTarget, ctx: SessionResolverContext): Promise<ResolveOutcome | null> {
    const explicitHost = extractTargetHost(target);
    if (!isLocalHost(explicitHost, ctx)) {
      // Yield to MeshSessionResolver for remote hosts.
      return null;
    }

    switch (target.kind) {
      case "session": {
        const { baseId } = parseHostQualifiedId(target.id);
        const session = this.store.getSession(baseId);
        if (!session) return null;
        return {
          status: "resolved",
          resolved: {
            session,
            matchedBy: "store.session_id",
            isRemote: !isLocalHost(session.authorityNode, ctx),
            isNew: false,
          },
        };
      }

      case "native": {
        const { baseId } = parseHostQualifiedId(target.id);
        if (target.harness) {
          const exact = this.store.findSessionByNative(target.harness, baseId);
          if (exact) {
            return {
              status: "resolved",
              resolved: {
                session: exact,
                matchedBy: "store.native_exact",
                isRemote: !isLocalHost(exact.authorityNode, ctx),
                isNew: false,
              },
            };
          }
          // Check if the native ID belongs to a DIFFERENT harness in the store (caller mismatch).
          const others = this.store.findSessionsByNativeId(baseId);
          if (others.length === 1) {
            return {
              status: "resolved",
              resolved: {
                session: others[0]!,
                matchedBy: "store.native_mismatch_candidate",
                isRemote: !isLocalHost(others[0]!.authorityNode, ctx),
                isNew: false,
              },
            };
          }
          if (others.length > 1) {
            return {
              status: "ambiguous",
              candidates: others,
              reason: `Native ID "${baseId}" exists in multiple harnesses (${others.map((s) => s.harness).join(", ")})`,
            };
          }
          return null;
        }

        const matches = this.store.findSessionsByNativeId(baseId);
        if (matches.length === 1) {
          return {
            status: "resolved",
            resolved: {
              session: matches[0]!,
              matchedBy: "store.native_id",
              isRemote: !isLocalHost(matches[0]!.authorityNode, ctx),
              isNew: false,
            },
          };
        }
        if (matches.length > 1) {
          return {
            status: "ambiguous",
            candidates: matches,
            reason: `Native ID "${baseId}" matches ${matches.length} sessions across harnesses (${matches.map((s) => s.harness).join(", ")})`,
          };
        }
        return null;
      }

      case "agent": {
        const { baseId } = parseHostQualifiedId(target.id);
        let agent = this.store.getAgent(baseId);
        if (!agent) {
          // Check global route alias.
          const aliasRoute = this.store.getRoute("global", baseId);
          if (aliasRoute?.targetKind === "agent") {
            agent = this.store.getAgent(aliasRoute.targetId);
          } else if (aliasRoute?.targetKind === "session") {
            const routedSession = this.store.getSession(aliasRoute.targetId);
            if (routedSession) {
              return {
                status: "resolved",
                resolved: {
                  session: routedSession,
                  matchedBy: "store.route_session",
                  isRemote: !isLocalHost(routedSession.authorityNode, ctx),
                  isNew: false,
                },
              };
            }
          }
        }
        if (!agent) return null;

        // Default for agent targets is "active" (reuse active session if one exists; spawn if none).
        const wantsNew = target.session === "new";
        if (!wantsNew) {
          const activeSessionId = this.store.getAgentActiveSessionId(agent.id);
          if (activeSessionId) {
            const active = this.store.getSession(activeSessionId);
            if (active && active.status !== "closed") {
              return {
                status: "resolved",
                resolved: {
                  session: active,
                  matchedBy: "store.agent_active_route",
                  isRemote: !isLocalHost(active.authorityNode, ctx),
                  isNew: false,
                },
              };
            }
          }
        }

        // Ephemeral candidate session — NOT written to SQLite until dispatch commits.
        const now = Date.now();
        const candidate: Session = {
          id: "",
          authorityNode: ctx.localNodeId,
          harness: agent.harness,
          nativeId: null,
          nativeHome: null,
          forkedFrom: null,
          agentId: agent.id,
          projectDir: agent.projectDir,
          status: "idle",
          policy: agent.policy,
          requestedRuntime: agent.runtime,
          observedRuntime: {},
          metadata: { agentName: agent.name },
          createdAt: now,
          updatedAt: now,
        };
        return {
          status: "resolved",
          resolved: {
            session: candidate,
            matchedBy: wantsNew ? "store.agent_new" : "store.agent_spawn",
            isRemote: false,
            isNew: true,
            candidateHarness: agent.harness,
            candidateProjectDir: agent.projectDir,
          },
        };
      }

      case "project": {
        const harness = target.harness ?? ctx.defaultHarness ?? "";
        const now = Date.now();
        const candidate: Session = {
          id: "",
          authorityNode: ctx.localNodeId,
          harness,
          nativeId: null,
          nativeHome: null,
          forkedFrom: null,
          agentId: null,
          projectDir: target.dir,
          status: "idle",
          policy: {},
          requestedRuntime: {},
          observedRuntime: {},
          metadata: {},
          createdAt: now,
          updatedAt: now,
        };
        return {
          status: "resolved",
          resolved: {
            session: candidate,
            matchedBy: "store.project_new",
            isRemote: false,
            isNew: true,
            candidateHarness: harness || undefined,
            candidateProjectDir: target.dir,
          },
        };
      }
    }
  }
}

export function extractTargetHost(target: SessionTarget): string | undefined {
  if (target.host) return target.host;
  if (target.kind === "session" || target.kind === "native" || target.kind === "agent") {
    return parseHostQualifiedId(target.id).host;
  }
  return undefined;
}
