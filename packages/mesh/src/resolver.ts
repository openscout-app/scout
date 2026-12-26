// @openscout/mesh — Read-only MeshSessionResolver.
// Resolves targets addressed to a remote peer (@host or target.host) without mutating SQLite.

import {
  extractTargetHost,
  isLocalHost,
  parseHostQualifiedId,
  type ResolveOutcome,
  type ScoutStore,
  type Session,
  type SessionResolver,
  type SessionResolverContext,
  type SessionTarget,
} from "@openscout/core";

export class MeshSessionResolver implements SessionResolver {
  readonly id = "mesh.remote";
  readonly priority = 20;

  constructor(private readonly store: ScoutStore) {}

  async resolve(target: SessionTarget, ctx: SessionResolverContext): Promise<ResolveOutcome | null> {
    const explicitHost = extractTargetHost(target);
    if (!explicitHost || isLocalHost(explicitHost, ctx)) {
      return null;
    }

    const peer = this.store.getPeer(explicitHost);
    if (!peer) {
      return {
        status: "not_found",
        reason: `Remote peer "${explicitHost}" is not registered.`,
      };
    }

    const now = Date.now();
    const baseId =
      target.kind === "session" || target.kind === "native" || target.kind === "agent"
        ? parseHostQualifiedId(target.id).baseId
        : "";
    const session: Session = {
      id: target.kind === "session" ? baseId : "",
      authorityNode: peer.nodeId,
      harness: target.kind === "native" || target.kind === "project" ? (target.harness ?? "") : "",
      nativeId: target.kind === "native" ? baseId : null,
      nativeHome: null,
      forkedFrom: null,
      agentId: target.kind === "agent" ? baseId : null,
      projectDir: target.kind === "project" ? target.dir : "",
      status: "unknown",
      policy: {},
      requestedRuntime: {},
      observedRuntime: {},
      metadata: { remotePeerLabel: peer.label },
      createdAt: now,
      updatedAt: now,
    };

    return {
      status: "resolved",
      resolved: {
        session,
        matchedBy: `mesh.peer:${peer.nodeId}`,
        isRemote: true,
        isNew: false,
      },
    };
  }
}
