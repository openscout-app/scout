/** Mesh diagnostics, node card and peer trust, machines, and peer-facing receivers. */
import type { TrustedPeerRecord } from "@openscout/protocol";
import { TRUSTED_PEER_PQ_KEY_METADATA, trustedPeerPqSigningKey } from "./mesh-peer-auth.js";
import { postQuantumStatusWithPairing } from "./post-quantum-refusal-log.js";
import type { MeshProjectSessionStartInput } from "./broker-session-wake.js";
import type { MeshSessionResolveRequest } from "./broker-session-address-forward.js";
import { MeshFeedbackError } from "./mesh-feedback.js";
import { MeshBridgeManagementError } from "./mesh-bridge-management.js";
import { MeshPingError } from "./mesh-ping.js";
import type { MeshNodeStateReport } from "./mesh-node-state.js";
import { MeshPeerReadError } from "./mesh-peer-read.js";
import { brokerAttributionFor, brokerPersonActorIds } from "./broker-attribution.js";
import { handleBrokerMeshApprovalsRoute } from "./mesh-approvals.js";
import { handleBrokerMeshPeerLinkRoute } from "./mesh-peer-link.js";
import {
  parseSessionKnowledgeSearchParams,
  type SessionKnowledgeSearchInput,
} from "./knowledge/session-search.js";
import type { RuntimeHttpResponseLike } from "./portable-types.js";
import { brokerDeliverRequestSchema } from "./broker-command-boundary-schemas.js";
import {
  json,
  notFound,
  parseBooleanQueryParam,
  readRequestBody,
  readValidatedRequestBody,
} from "./broker-http-helpers.js";
import { MachineInventoryUnavailableError } from "./broker-machine-service.js";
import type {
  MeshCollaborationEventBundle,
  MeshCollaborationRecordBundle,
  MeshInvocationBundle,
  MeshMessageBundle,
} from "./mesh-forwarding.js";
import { nodeFingerprint, nodeKeyId, type SignedNodeCard } from "./node-identity.js";
import { TrustEnrollmentError } from "./mesh-trust-enrollment.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

function trustEnrollmentFailure(response: RuntimeHttpResponseLike, error: unknown): void {
  if (error instanceof TrustEnrollmentError) {
    json(response, 400, {
      error: "trust_enrollment_failed",
      reason: error.reason,
      detail: error.message,
    });
    return;
  }
  badRequest(response, error);
}

function trustPersistenceUnavailable(response: RuntimeHttpResponseLike): void {
  json(response, 503, {
    error: "trust_persistence_unavailable",
    detail: "broker SQLite persistence is disabled; trusted peers are unavailable",
  });
}

/** Full-length lowercase SHA-256 hex key ID, or null when malformed. */
function normalizeTrustKeyId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

export async function handleMeshDiagnosticsRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps } = ctx.services;

  if (url.pathname.startsWith("/v1/mesh/approvals/") || url.pathname.startsWith("/v1/approvals/remote")) {
    if (await handleBrokerMeshApprovalsRoute(request, response, url, method, deps.meshApprovals ?? {})) return true;
  }
  if (url.pathname === "/v1/mesh/changes/stream" || url.pathname.startsWith("/v1/mesh/peer-")) {
    if (await handleBrokerMeshPeerLinkRoute(request, response, url, method, deps.meshPeerLinks ?? {})) return true;
  }
  if (method === "GET" && url.pathname === "/v1/mesh/diagnostics") {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (!deps.readMeshDiagnostics) { json(response, 503, { error: "mesh_diagnostics_unavailable" }); return true; }
    try { json(response, 200, deps.readMeshDiagnostics()); }
    catch { json(response, 503, { error: "mesh_diagnostics_unavailable" }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/mesh/ping") {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (!deps.meshPing) { json(response, 503, { error: "mesh_ping_unavailable" }); return true; }
    const body = await readRequestBody<unknown>(request, { maxBytes: 1024 }).catch(() => null);
    const input = body as { target?: unknown } | null;
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1
      || typeof input.target !== "string" || !input.target.trim() || input.target.length > 512) {
      json(response, 400, { error: "invalid_mesh_ping" }); return true;
    }
    try { json(response, 200, await deps.meshPing(input.target.trim())); }
    catch (error) { json(response, error instanceof MeshPingError ? error.status : 502,
      { error: error instanceof MeshPingError ? error.code : "mesh_ping_failed",
        ...(error instanceof MeshPingError && error.detail ? { detail: error.detail } : {}) }); }
    return true;
  }
  if ((method === "GET" && url.pathname === "/v1/mesh/bridge")
    || (method === "POST" && url.pathname === "/v1/mesh/bridge/config")
    || (method === "POST" && url.pathname === "/v1/mesh/bridge/control")) {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (!deps.meshBridge) { json(response, 503, { error: "bridge_management_unavailable" }); return true; }
    try {
      if (method === "GET") { json(response, 200, deps.meshBridge.read()); return true; }
      const body = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => null);
      if (url.pathname.endsWith("/config")) { json(response, 200, await deps.meshBridge.configure(body)); return true; }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("action" in body)) {
        json(response, 400, { error: "invalid_bridge_action" }); return true;
      }
      json(response, 200, await deps.meshBridge.control(body.action));
    } catch (error) {
      json(response, error instanceof MeshBridgeManagementError ? error.status : 503,
        { error: error instanceof MeshBridgeManagementError ? error.code : "bridge_management_unavailable" });
    }
    return true;
  }
  if (method === "POST" && (url.pathname === "/v1/diagnostics/reports/collect"
    || url.pathname === "/v1/diagnostics/reports/upload"
    || url.pathname === "/v1/mesh/bridge/inventory"
    || url.pathname === "/v1/mesh/bridge/feedback/collect"
    || url.pathname === "/v1/mesh/bridge/feedback/upload")) {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped
      || (url.pathname.endsWith("/inventory") && (!["loopback", "unix-socket"].includes(context.transport)
        || context.peer || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined))) {
      json(response, 403, { error: "local_bridge_required" }); return true;
    }
    if (!deps.meshFeedback) { json(response, 503, { error: "feedback_unavailable" }); return true; }
    try {
      const body = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => null);
      if (url.pathname.endsWith("/inventory")) {
        json(response, 200, await deps.meshFeedback.inventory(body));
        return true;
      }
      const bridge = url.pathname.startsWith("/v1/mesh/bridge/");
      const result = url.pathname.endsWith("/collect")
        ? await deps.meshFeedback.collect(body, bridge) : await deps.meshFeedback.upload(body, bridge);
      json(response, 200, result);
    } catch (error) {
      json(response, error instanceof MeshFeedbackError ? error.status : 503,
        { error: error instanceof MeshFeedbackError ? error.code : "feedback_unavailable" });
    }
    return true;
  }

  return false;
}

export async function handleMeshTrustRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation } = ctx;
  const { brokerService, meshTrust, approvePeerEnrollment, revokeHubPeer } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/node") {
    const node = await brokerService.readNode();
    // Mesh trust cone §1: the signed node card rides the public node route so
    // enrolling peers can fetch and verify this node's identity. The gate mode
    // is operator-facing rollout state for `scout mesh status`.
    json(response, 200, meshTrust
      ? { ...node, card: meshTrust.nodeCard(), gateMode: meshTrust.gateMode() }
      : node);
    return true;
  }

  // ─── Mesh trust enrollment (docs/proposals/mesh-trust-cone.md §3) ─────────
  // begin/reveal are the public handshake (rate-limited per remote address);
  // status/approve/reject are loopback-only operator acts — remote reachability
  // is denied by the ingress gate's route matrix, not here.

  if (method === "POST" && url.pathname === "/v1/trust/enroll/begin") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    const remoteAddress = request.transportContext?.remoteAddress ?? "unknown";
    if (!meshTrust.rateLimiter.allow(remoteAddress)) {
      json(response, 429, { error: "rate_limited", detail: "too many enrollment attempts" });
      return true;
    }
    try {
      const body = await readRequestBody<{ card: SignedNodeCard; commitment: string }>(request);
      const result = meshTrust.enrollment.begin({
        card: body.card,
        commitment: body.commitment,
        remoteAddress,
      });
      json(response, 200, { ...result, card: meshTrust.nodeCard() });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/reveal") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    const remoteAddress = request.transportContext?.remoteAddress ?? "unknown";
    if (!meshTrust.rateLimiter.allow(remoteAddress)) {
      json(response, 429, { error: "rate_limited", detail: "too many enrollment attempts" });
      return true;
    }
    try {
      const body = await readRequestBody<{ enrollmentId: string; nonce: string }>(request);
      json(response, 200, meshTrust.enrollment.reveal({
        enrollmentId: body.enrollmentId,
        nonce: body.nonce,
      }));
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/trust/enroll/status") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    const enrollmentId = url.searchParams.get("enrollmentId")?.trim();
    if (!enrollmentId) {
      badRequest(response, "missing enrollmentId");
      return true;
    }
    try {
      json(response, 200, { enrollmentId, state: meshTrust.enrollment.status(enrollmentId) });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/approve") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    try {
      const body = await readRequestBody<{ enrollmentId: string; tier: string }>(request);
      if (body.tier !== "observe" && body.tier !== "control") {
        badRequest(response, "tier must be observe or control");
        return true;
      }
      const grant = approvePeerEnrollment(body.enrollmentId, body.tier);
      if (!grant) {
        json(response, 503, {
          error: "trust_persistence_unavailable",
          detail: "broker SQLite persistence is disabled; the grant was not persisted",
        });
        return true;
      }
      json(response, 200, { grant });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/reject") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    try {
      const body = await readRequestBody<{ enrollmentId: string }>(request);
      meshTrust.enrollment.reject({ enrollmentId: body.enrollmentId });
      json(response, 200, { enrollmentId: body.enrollmentId, state: "rejected" });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return true;
  }

  // Responder-side operator listing: lets the local CLI show in-flight
  // enrollments (SAS words included) so the operator can approve one.
  if (method === "GET" && url.pathname === "/v1/trust/enroll/sessions") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    json(response, 200, { sessions: meshTrust.enrollment.list() });
    return true;
  }

  // ─── Mesh trust operator surface (docs/proposals/mesh-trust-cone.md §7) ───
  // peers/revoke/grant manage this node's own trusted_peers rows. All are
  // loopback-only operator acts (route matrix tier: local); remote peers can
  // never reach them.

  if (method === "GET" && url.pathname === "/v1/trust/peers") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return true;
    }
    // Scout 0.7.2: say per peer whether its ML-DSA-65 key is on file, and
    // which peers were refused for being classical-only, with the upgrade.
    const postQuantum = postQuantumStatusWithPairing();
    const withPostQuantum = (peer: TrustedPeerRecord) => ({
      ...peer,
      postQuantum: Boolean(trustedPeerPqSigningKey(peer.metadata)),
    });
    json(response, 200, {
      peers: meshTrust.peers.listTrustedPeers().map(withPostQuantum),
      // Keys on hold are listed apart, so older clients reading `peers` never
      // take one for a key in use.
      held: (meshTrust.peers.listHeldTrustedPeers?.() ?? []).map(withPostQuantum),
      postQuantum,
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/trust/restore") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    if (!meshTrust.peers?.restoreTrustedPeer) {
      trustPersistenceUnavailable(response);
      return true;
    }
    try {
      const body = await readRequestBody<{ keyId: string }>(request);
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return true;
      }
      if (!meshTrust.peers.restoreTrustedPeer(keyId)) {
        json(response, 404, {
          error: "not_on_hold",
          detail: "no trusted peer key on hold with that key ID",
        });
        return true;
      }
      json(response, 200, { keyId, state: "restored" });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/trust/revoke") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return true;
    }
    try {
      const body = await readRequestBody<{ keyId: string }>(request);
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return true;
      }
      // Withdraw approval consent before revoking trust, including on Hub approvals.
      let revoked: boolean;
      try {
        revoked = revokeHubPeer(keyId);
      } catch {
        json(response, 503, { error: "approvals_config_unavailable" });
        return true;
      }
      if (!revoked) {
        json(response, 404, {
          error: "unknown_peer",
          detail: "no active or held trusted peer with that key ID",
        });
        return true;
      }
      json(response, 200, { keyId, state: "revoked" });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  // Two shapes (docs/proposals/mesh-trust-cone.md §7 "adjust tier"):
  // - {keyId, tier, label?} adjusts an existing peer's tier/label.
  // - {keyId, publicKey, fingerprint, label, tier, nodeId?, grantedVia?,
  //   tlsSpkiFingerprint?} installs a grant directly — SAS initiator confirm
  //   and SSH install-grant (§3c). Key ID and fingerprint are re-derived from
  //   the public key so a mismatched card cannot be stored. TLS pin is only
  //   stored when well-formed (never-clear on absent).
  if (method === "POST" && url.pathname === "/v1/trust/grant") {
    if (!meshTrust) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return true;
    }
    try {
      const body = await readRequestBody<{
        keyId: string;
        tier: string;
        label?: string;
        publicKey?: string;
        fingerprint?: string;
        nodeId?: string;
        grantedVia?: string;
        tlsSpkiFingerprint?: string;
        pqSigningPublicKey?: string;
      }>(request);
      if (body.tier !== "observe" && body.tier !== "control") {
        badRequest(response, "tier must be observe or control");
        return true;
      }
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return true;
      }
      if (body.publicKey) {
        const label = body.label?.trim();
        const fingerprint = body.fingerprint?.trim();
        if (!label || !fingerprint) {
          badRequest(response, "a direct grant requires label and fingerprint alongside publicKey");
          return true;
        }
        if (nodeKeyId(body.publicKey) !== keyId) {
          badRequest(response, "keyId does not match the supplied public key");
          return true;
        }
        if (nodeFingerprint(body.publicKey) !== fingerprint) {
          badRequest(response, "fingerprint does not match the supplied public key");
          return true;
        }
        const grantedVia =
          body.grantedVia === "ssh" || body.grantedVia === "github" || body.grantedVia === "sas"
            ? body.grantedVia
            : "sas";
        const tlsPin = body.tlsSpkiFingerprint?.trim();
        if (tlsPin !== undefined && tlsPin !== "" && !/^[0-9a-f]{64}$/.test(tlsPin)) {
          badRequest(response, "tlsSpkiFingerprint must be 64 lowercase hex chars when provided");
          return true;
        }
        const pqKey = body.pqSigningPublicKey?.trim();
        if (pqKey && Buffer.from(pqKey, "base64").length !== 1952 /* ML-DSA-65 public key */) {
          badRequest(response, "pqSigningPublicKey must be a base64 ML-DSA-65 public key");
          return true;
        }
        const peer: TrustedPeerRecord = {
          keyId,
          publicKey: body.publicKey,
          fingerprint,
          ...(body.nodeId?.trim() ? { nodeId: body.nodeId.trim() } : {}),
          label,
          tier: body.tier,
          grantedVia,
          grantedAt: Date.now(),
          ...(tlsPin ? { tlsSpkiFingerprint: tlsPin } : {}),
          ...(pqKey ? { metadata: { [TRUSTED_PEER_PQ_KEY_METADATA]: pqKey } } : {}),
        };
        // An enrollment: a node trusted again under a new key puts its old one on hold.
        const superseded = meshTrust.peers.upsertTrustedPeer(peer, { supersede: true }) ?? [];
        json(response, 200, { peer, ...(superseded.length > 0 ? { superseded } : {}) });
        return true;
      }
      const existing = meshTrust.peers.trustedPeer(keyId);
      if (!existing) {
        json(response, 404, {
          error: "unknown_peer",
          detail: "no active trusted peer with that key ID; enroll first (scout mesh enroll)",
        });
        return true;
      }
      const peer: TrustedPeerRecord = {
        ...existing,
        tier: body.tier,
        label: body.label?.trim() || existing.label,
      };
      meshTrust.peers.upsertTrustedPeer(peer);
      json(response, 200, { peer });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleMachineAndMeshNodeRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps, nodeId, brokerService, machines, currentNodes } = ctx.services;

  // ── Machines (docs/eng/sco-104-machines.md) ────────────────────────────
  // The roster is durable, so every route here needs the store; without it the
  // honest answer is 503, not an empty list that reads like "no machines".
  if (url.pathname === "/v1/machines" || url.pathname.startsWith("/v1/machines/")) {
    if (!machines?.available) {
      json(response, 503, {
        error: "machines_unavailable",
        detail: "machine inventory requires broker SQLite persistence",
      });
      return true;
    }

    try {
      if (method === "GET" && url.pathname === "/v1/machines") {
        // A display reader can join the pass it saw in progress without
        // forcing another discovery scan.
        const refresh = parseBooleanQueryParam(url.searchParams.get("refresh")) === true;
        const wait = parseBooleanQueryParam(url.searchParams.get("wait")) === true;
        json(response, 200, await machines.list({ refresh, wait }));
        return true;
      }

      if (method === "POST" && url.pathname === "/v1/machines/scan") {
        json(response, 200, await machines.scan({ refresh: true }));
        return true;
      }

      const machineMatch = method === "GET" || method === "PATCH" || method === "DELETE"
        ? url.pathname.match(/^\/v1\/machines\/([^/]+)$/)
        : null;
      if (machineMatch) {
        const reference = decodeURIComponent(machineMatch[1] ?? "");
        const resolved = machines.resolve(reference);
        if (!resolved) {
          notFound(response);
          return true;
        }
        if ("ambiguous" in resolved) {
          json(response, 400, {
            error: "ambiguous_machine",
            detail: `"${reference}" matches ${resolved.ambiguous.length} machines; use an exact id`,
            candidates: resolved.ambiguous,
          });
          return true;
        }

        if (method === "GET") {
          json(response, 200, resolved.machine);
          return true;
        }

        if (method === "PATCH") {
          const body = await readRequestBody<{
            displayName?: string | null;
            notes?: string | null;
            pinned?: boolean;
          }>(request);
          const updated = machines.annotate(resolved.machine.id, {
            ...(body?.displayName !== undefined ? { displayName: body.displayName } : {}),
            ...(body?.notes !== undefined ? { notes: body.notes } : {}),
            ...(typeof body?.pinned === "boolean" ? { pinned: body.pinned } : {}),
          });
          if (!updated) {
            notFound(response);
            return true;
          }
          json(response, 200, updated);
          return true;
        }

        if (method === "DELETE") {
          json(response, 200, { forgotten: machines.forget(resolved.machine.id) });
          return true;
        }
      }
    } catch (error) {
      if (error instanceof MachineInventoryUnavailableError) {
        json(response, 503, { error: "machines_unavailable", detail: error.message });
        return true;
      }
      badRequest(response, error);
      return true;
    }
  }

  if (method === "GET" && url.pathname === "/v1/mesh/nodes") {
    json(response, 200, currentNodes());
    return true;
  }

  // Observe-tier compact node state (mesh trust cone §4). The remote-tier twin
  // of the local-only home feed: identity plus bounded workload state for the
  // agents homed HERE, so a peer's Network view can distinguish "broker
  // answered" from "workload unknown" without any local route being widened.
  if (method === "GET" && url.pathname === "/v1/mesh/node-state") {
    if (!brokerService.readMeshNodeState) {
      notFound(response);
      return true;
    }
    const report = await brokerService.readMeshNodeState({
      ...(url.searchParams.get("projectRoot") ? { projectRoot: url.searchParams.get("projectRoot")! } : {}),
      ...(url.searchParams.get("agentId") ? { agentId: url.searchParams.get("agentId")! } : {}),
    });
    const callerTier = request.transportContext?.peer?.tier;
    json(response, 200, callerTier ? { ...report as MeshNodeStateReport, callerTier } : report);
    return true;
  }

  // Cross-host session search (control tier): a peer in this operator's mesh
  // asks this host to run one query over its own index. Only bounded hits
  // leave the host, never a transcript. Same trust as starting a session
  // here, which could read the transcripts directly; guests never reach it.
  if (method === "GET" && url.pathname === "/v1/mesh/knowledge/search") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    if (!deps.searchSessionKnowledge) { notFound(response); return true; }
    let input: SessionKnowledgeSearchInput;
    try { input = parseSessionKnowledgeSearchParams(url.searchParams); }
    catch (error) { json(response, 400, { error: "invalid_search_query", detail: error instanceof Error ? error.message : String(error) }); return true; }
    try { json(response, 200, { nodeId, ...deps.searchSessionKnowledge(input) }); }
    catch (error) { json(response, 503, { error: "session_search_unavailable", detail: error instanceof Error ? error.message : String(error) }); }
    return true;
  }

  return false;
}

export async function handleMeshPeerReadRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method, access, mayUseControlRoute } = ctx;
  const { deps } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/mesh/peer-read") {
    if (!mayUseControlRoute(false) || access.restricted()) { json(response, 403, { error: "local_only" }); return true; }
    if (!deps.meshPeerRead) { notFound(response); return true; }
    try {
      json(response, 200, await deps.meshPeerRead({ url: url.searchParams.get("url"), path: url.searchParams.get("path") }));
    } catch (error) {
      if (!(error instanceof MeshPeerReadError)) throw error;
      json(response, error.status, { error: error.code });
    }
    return true;
  }

  return false;
}

export async function handleMeshReceiverRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation, attributedTaskReply, assertActorMutation } = ctx;
  const {
    deps,
    meshDiscoveryService,
    meshHttpService,
    resolveMeshSessionAddress,
    wakeMeshHarnessSession,
    startMeshProjectSession,
    deliveryAcceptanceService,
    meshBind,
    currentAttributionSnapshot,
  } = ctx.services;

  if (method === "POST" && url.pathname === "/v1/mesh/discover") {
    try {
      const body = await readRequestBody<{ seeds?: string[] }>(request);
      const result = await meshDiscoveryService.discoverPeers(body.seeds ?? []);
      json(response, 200, {
        ok: true,
        discovered: result.discovered,
        probes: result.probes,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  // P1.5 restart-free bind flip (§11.5): machine-local only — re-check
  // transport regardless of gate mode so verify-warn never elevates this.
  if (method === "POST" && url.pathname === "/v1/mesh/bind") {
    if (!meshBind) {
      notFound(response);
      return true;
    }
    if (denyRemoteMutation()) return true;
    try {
      const body = await readRequestBody<{ scope?: string }>(request);
      const scope = body.scope?.trim().toLowerCase();
      if (scope !== "mesh" && scope !== "local") {
        badRequest(response, "scope must be \"mesh\" or \"local\"");
        return true;
      }
      const state = await meshBind.applyScope(scope);
      json(response, 200, { bind: state });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/messages") {
    try {
      const bundle = await readRequestBody<MeshMessageBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.message.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.message = { ...bundle.message, actorId: attribution.actorId, metadata: { ...bundle.message.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveMessageBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && (url.pathname === "/v1/mesh/tasks/ask" || url.pathname === "/v1/mesh/tasks/reply")) {
    try {
      if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
      if (url.pathname.endsWith("/reply")) {
        const input = await readRequestBody<import("@openscout/protocol").ScoutTaskReply>(request);
        if (!input.ref) throw new Error("mesh task replies require --ref");
        json(response, 200, await deps.tasks.reply(attributedTaskReply(input)));
      } else {
        const input = await readValidatedRequestBody(request, brokerDeliverRequestSchema);
        if (!input.task?.ref && !input.task?.continue) throw new Error("mesh task asks require --ref or --continue");
        const attribution = brokerAttributionFor({ claimedActorId: input.caller?.actorId ?? input.requesterId,
          context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
        const includeRequesterId = input.requesterId !== undefined || input.caller?.actorId === undefined;
        const applyAttribution = () => ({
          ...input,
          caller: { ...input.caller, actorId: attribution.actorId },
          ...(includeRequesterId ? { requesterId: attribution.actorId } : {}),
          messageMetadata: { ...input.messageMetadata, attribution },
          invocationMetadata: { ...input.invocationMetadata, attribution },
          ...(input.workItem ? { workItem: { ...input.workItem, metadata: { ...input.workItem.metadata, attribution } } } : {}),
        });
        json(response, 202, await deliveryAcceptanceService.accept(input, { executionPayload: applyAttribution() }));
      }
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/invocations") {
    try {
      const bundle = await readRequestBody<MeshInvocationBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.invocation.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.invocation = { ...bundle.invocation, requesterId: attribution.actorId, metadata: { ...bundle.invocation.metadata, attribution } };
      if (bundle.message) bundle.message = { ...bundle.message, actorId: attribution.actorId, metadata: { ...bundle.message.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveInvocationBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/resolve") {
    try {
      const input = await readRequestBody<Partial<MeshSessionResolveRequest>>(request);
      const handle = typeof input?.handle === "string" ? input.handle.trim() : "";
      const host = typeof input?.host === "string" ? input.host.trim() : "";
      if (!handle || !host) {
        json(response, 400, { error: "handle and host are required" });
        return true;
      }
      if (!resolveMeshSessionAddress) {
        json(response, 404, { error: "not_found", detail: "this broker does not support session-address lookup" });
        return true;
      }
      // A miss rides a 200 {ok:false} body so the caller can tell "the owner
      // has no such session" from a transport failure.
      json(response, 200, resolveMeshSessionAddress({
        handle,
        host,
        ...(typeof input?.harness === "string" && input.harness.trim() ? { harness: input.harness.trim() } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/wake") {
    try {
      const input = await readRequestBody<{
        nativeSessionId?: string;
        harness?: string;
        projectPath?: string;
        forkIfLive?: boolean;
      }>(request);
      const nativeSessionId = input?.nativeSessionId?.trim();
      if (!nativeSessionId) {
        json(response, 400, { error: "nativeSessionId is required" });
        return true;
      }
      if (!wakeMeshHarnessSession) {
        json(response, 200, {
          ok: false,
          reason: "session_unknown",
          detail: "this broker does not support mesh session wake",
        });
        return true;
      }
      // Domain misses ride a 200 {ok:false} body so callers can tell them
      // apart from transport failures (which surface as non-2xx).
      json(response, 200, await wakeMeshHarnessSession({
        nativeSessionId,
        ...(input?.harness?.trim() ? { harness: input.harness.trim() } : {}),
        ...(input?.projectPath?.trim() ? { projectPath: input.projectPath.trim() } : {}),
        ...(input?.forkIfLive === true ? { forkIfLive: true } : {}),
        ...(request.transportContext?.peer ? { peerKeyId: request.transportContext.peer.keyId } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/start") {
    try {
      const input = await readRequestBody<Partial<MeshProjectSessionStartInput>>(request);
      const projectPath = typeof input?.projectPath === "string" ? input.projectPath.trim() : "";
      if (!projectPath) {
        json(response, 400, { error: "projectPath is required" });
        return true;
      }
      if (!startMeshProjectSession) {
        json(response, 200, {
          ok: false,
          reason: "unsupported",
          detail: "this broker does not support mesh session start",
        });
        return true;
      }
      const optional = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
      const rawHint = input?.projectHint && typeof input.projectHint === "object" && !Array.isArray(input.projectHint)
        ? input.projectHint
        : undefined;
      const projectHint = rawHint
        ? {
            ...(optional(rawHint.gitRemote) ? { gitRemote: optional(rawHint.gitRemote) } : {}),
            ...(optional(rawHint.name) ? { name: optional(rawHint.name) } : {}),
            ...(optional(rawHint.relativePath) ? { relativePath: optional(rawHint.relativePath) } : {}),
          }
        : undefined;
      const hasProjectHint = Boolean(projectHint && Object.keys(projectHint).length > 0);
      const workspace = input?.workspace === "new_worktree" || input?.workspace === "same"
        ? input.workspace
        : undefined;
      const executionMode = input?.executionMode === "work" || input?.executionMode === "workload"
        ? input.executionMode
        : undefined;
      const sandbox = input?.sandbox && typeof input.sandbox === "object" && !Array.isArray(input.sandbox)
        ? input.sandbox
        : undefined;
      // Domain misses ride a 200 {ok:false} body, as with mesh session wake.
      json(response, 200, await startMeshProjectSession({
        projectPath,
        ...(hasProjectHint ? { projectHint } : {}),
        ...(optional(input?.harness) ? { harness: optional(input?.harness) } : {}),
        ...(optional(input?.profile) ? { profile: optional(input?.profile) } : {}),
        ...(optional(input?.model) ? { model: optional(input?.model) } : {}),
        ...(optional(input?.reasoningEffort) ? { reasoningEffort: optional(input?.reasoningEffort) } : {}),
        ...(optional(input?.placement) ? { placement: optional(input?.placement) } : {}),
        ...(workspace ? { workspace } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(optional(input?.workload) ? { workload: optional(input?.workload) } : {}),
        ...(optional(input?.requesterId) ? { requesterId: optional(input?.requesterId) } : {}),
        ...(request.transportContext?.peer ? { peerKeyId: request.transportContext.peer.keyId } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/collaboration/records") {
    try {
      const bundle = await readRequestBody<MeshCollaborationRecordBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.record.createdById, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.record = {
        ...bundle.record,
        createdById: attribution.actorId,
        ...(bundle.record.kind === "question" ? {
          ...(bundle.record.askedById !== undefined ? { askedById: attribution.actorId } : {}),
          ...(bundle.record.answeredById !== undefined ? { answeredById: attribution.actorId } : {}),
        } : {}),
        metadata: { ...bundle.record.metadata, attribution },
      } as typeof bundle.record;
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveCollaborationRecordBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/collaboration/events") {
    try {
      const bundle = await readRequestBody<MeshCollaborationEventBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.event.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.event = { ...bundle.event, actorId: attribution.actorId, metadata: { ...bundle.event.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveCollaborationEventBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
