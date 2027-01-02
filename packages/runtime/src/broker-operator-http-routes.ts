/** Operator hub, decision cards, permissions, harness hooks and operator attention. */
import {
  applyComputerPolicyChange,
  DeputyRequestSchema,
  evaluateComputerPolicy,
  evaluatePrincipalAccess,
  isMemoryRadarPointer,
  isMemoryRadarScope,
  isTaskReadyDecision,
  normalizeComputerPolicyAgent,
  parseComputerPolicyCapability,
  parseComputerPolicyChange,
  parsePolicyPrincipal,
  parsePrincipalAccessTarget,
} from "@openscout/protocol";
import type { DeputyRequest, HubChange, HubProposal } from "@openscout/protocol";
import { RunDoneRefused } from "./work-run.js";
import { projectConnectionsSnapshot } from "./connections-projection.js";
import { guestGrantStatus } from "./guest-access.js";
import type { MeshBindState } from "./mesh-bind-controller.js";
import { meshEnrollmentAttention } from "./broker-operator-attention-service.js";
import {
  applyPrincipalPolicy,
  computerPolicyPreview,
  hubChange,
  hubObject,
  notificationPatch,
  principalPolicyChange,
  principalPolicyPreview,
} from "./operator-hub.js";
import { lifecycleErrors, lifecycleTail, onLifecycle } from "./lifecycle/index.js";
import { hookMetaFromHeaders, resolveRawLifecycle } from "./lifecycle/raw.js";
import { TaskReadyError } from "./broker-task-ready.js";
import { productionHandoffReadiness } from "./supervision-handoff/contracts.js";
import {
  permissionAnswerVia,
  PermissionDeliveryUnconfirmedError,
  PermissionRequestEndedError,
  pendingPermissionsView,
} from "./broker-permission-service.js";
import { parsePermissionDesktopReport } from "./permission-alerts.js";
import { CloudSteerApprovalError } from "./cloud-steer-approvals.js";
import { DecisionAnswerError } from "./broker-decision-cards.js";
import { radarQuery } from "./memory/radar-service.js";
import {
  DEPUTY_LEDGER_KINDS,
  DeputyAckSchema,
  DeputyLedgerError,
  type DeputyLedgerKind,
} from "./deputy-ledger.js";
import { NATIVE_PERMISSION_BODY_LIMIT_BYTES, NativePermissionAskError, type NativePermissionAsk } from "./native-permission.js";
import { HarnessHooksError } from "./harness-hooks.js";
import {
  brokerAttributionFor,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import { hasRetiredEndpointRegistration } from "./broker-endpoint-selection.js";
import {
  json,
  jsonWithHeaders,
  notFound,
  readRequestBody,
  readValidatedRequestBody,
  senderUnverified,
} from "./broker-http-helpers.js";
import { permissionHistory, saveHistoricalRule } from "./continuation/permission-history.js";
import {
  continuationAuditPath,
  continuationPolicyPath,
  loadContinuationPolicy,
} from "./continuation/grants.js";
import {
  classifierCredentialsPath,
  isClassifierProviderSelection,
} from "./continuation/classifier-credentials.js";
import { PermissionClassifier } from "./continuation/permission-classifier.js";
import {
  appendPermissionRule,
  changeGlobalPermissionRule,
  dryRunPermissionRule,
  grantChain,
  PERMISSION_DECISIONS,
  PermissionRuleError,
  permissionRulesView,
  permissionStats,
  readChainGrants,
  readPermissionLog,
  readPermissionMode,
  revokeChain,
  setPermissionClassifierConfig,
  setPermissionMode,
  type PermissionLogQuery,
} from "./continuation/permission-log.js";
import { chainGrantEndedReason, chainMembers } from "./continuation/chain-grants.js";
import { advisePermissions } from "./continuation/permission-advisor.js";
import type { PermissionList } from "./continuation/rules.js";
import { isHookHarness, type HookHarness } from "./harness-adapter/request-harness.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest, isLocalReviewOperator } from "./broker-http-route-helpers.js";
import { expectResponseWait } from "./slow-log.js";

export async function handleOperatorHubRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access } = ctx;
  const {
    deps,
    nodeId,
    meshId,
    brokerService,
    meshTrust,
    currentNodes,
    approvePeerEnrollment,
    revokeHubPeer,
  } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/connections") {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest || context.peer
      || context.scoped || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const localNode = await brokerService.readNode();
    const bindState = (deps.meshBind?.getState() as Partial<MeshBindState> | undefined) ?? null;
    const nodeCard = meshTrust?.nodeCard() ?? deps.guest?.nodeCard?.() ?? null;
    const gateMode = meshTrust?.gateMode() ?? null;
    const trustedPeers = meshTrust?.peers?.listTrustedPeers() ?? [];
    const pendingEnrollments = meshTrust?.enrollment.list().filter((entry) => entry.state === "ready").length ?? 0;
    const guestGrants = deps.guest?.grants?.listForConnections(Date.now()) ?? [];
    const proposals = deps.operatorHub ? deps.operatorHub.read().proposals : [];
    const snapshot = projectConnectionsSnapshot({
      localNode,
      nodes: Object.values(currentNodes()),
      bindState,
      nodeCard,
      gateMode,
      trustedPeers,
      pendingEnrollments,
      guestGrants,
      proposals,
    });
    json(response, 200, snapshot);
    return true;
  }
  if (url.pathname.startsWith("/v1/hub/")) {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest || context.peer
      || context.scoped || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (url.pathname.startsWith("/v1/hub/share/")) {
      if (!isLocalReviewOperator(request)) {
        json(response, 403, { error: "operator_attribution_required" }); return true;
      }
      const shares = deps.sessionShares;
      if (!shares) { json(response, 503, { error: "shares_unavailable" }); return true; }
      try {
        if (method === "GET" && url.pathname === "/v1/hub/share/status") {
          json(response, 200, shares.status(url.searchParams.get("sessionId")));
        } else if (method === "POST" && url.pathname === "/v1/hub/share/start") {
          json(response, 200, shares.start(hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }))));
        } else if (method === "POST" && url.pathname === "/v1/hub/share/stop") {
          json(response, 200, shares.stop(hubObject(await readRequestBody(request, { maxBytes: 4096 })).sessionId));
        } else {
          json(response, 404, { error: "not_found" });
        }
      } catch (error) { badRequest(response, error); }
      return true;
    }
    const store = deps.operatorHub;
    if (!store) { json(response, 503, { error: "hub_unavailable" }); return true; }
    const approve = method === "POST" ? url.pathname.match(/^\/v1\/hub\/proposals\/([^/]+)\/approve$/) : null;
    const decline = method === "POST" ? url.pathname.match(/^\/v1\/hub\/proposals\/([^/]+)\/decline$/) : null;
    const decision = approve ?? decline;
    const prefsWrite = method === "PATCH" && url.pathname === "/v1/hub/notifications/prefs";
    const computerPolicyWrite = method === "PATCH" && url.pathname === "/v1/hub/computer-policy";
    if ((prefsWrite || computerPolicyWrite || decision) && !isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_attribution_required" }); return true;
    }
    const policyPath = deps.permissionFiles?.policyPath ?? continuationPolicyPath();
    const peers = () => (meshTrust?.peers?.listTrustedPeers() ?? []).map(({ keyId, label, tier, nodeId }) => ({ keyId, label, tier, nodeId }));
    const preview = (change: HubChange): unknown => {
      switch (change.kind) {
        case "principal-policy": return principalPolicyPreview(store.policies(), change);
        case "computer-policy": {
          const { kind: _, ...patch } = change;
          return computerPolicyPreview(store.computerPolicy(), patch);
        }
        case "notifications": {
          const before = store.read().prefs;
          return { before, after: { ...before, ...change.patch } };
        }
        case "hook-repair":
          if (!deps.harnessHooks) throw new Error("Harness hooks are unavailable");
          return deps.harnessHooks.apply(change.harness, { dryRun: true });
        case "access-rule":
          return changeGlobalPermissionRule(change, policyPath);
        case "host-enroll": {
          const enrollment = meshTrust?.enrollment.list().find(entry => entry.id === change.enrollmentId && entry.state === "ready");
          if (!enrollment) throw new Error("No ready mesh enrollment with that ID");
          return { before: peers().find(peer => peer.keyId === enrollment.remoteCard.keyId) ?? null,
            after: { ...enrollment.remoteCard, tier: change.tier }, expiresAt: enrollment.expiresAt };
        }
        case "host-revoke": {
          const before = peers().find(peer => peer.keyId === change.keyId);
          if (!before) throw new Error("No active trusted peer with that key ID");
          return { before, after: null };
        }
        case "guest-revoke": {
          const grants = deps.guest?.grants;
          if (!grants) throw new Error("Guest grants are unavailable");
          const now = Date.now();
          // Direct indexed lookup avoids the 500-row historical cap of list().
          const candidate = change.grantId
            ? grants.byId(change.grantId)
            : change.requestId
              ? grants.byRequestId(change.requestId)
              : undefined;
          const match = candidate && guestGrantStatus(candidate, now) === "active" ? candidate : undefined;
          if (!match) throw new Error("No active guest grant matching that ID");
          // Exclude volatile lastUsedAt so guest traffic between proposal creation and
          // operator approval never causes a spurious proposal_changed conflict.
          const before = {
            id: match.id,
            requestId: match.requestId,
            keyId: match.keyId,
            label: match.label,
            actorId: match.actorId,
            allowedTargets: match.allowedTargets,
            expiresAt: match.expiresAt,
            status: "active" as const,
          };
          return { before, after: { ...before, status: "revoked" as const } };
        }
      }
    };
    try {
      if (method === "GET" && url.pathname === "/v1/hub/status") {
        const hooks = deps.harnessHooks;
        const hookHealth = hooks ? await Promise.all([hooks.status(), hooks.lifecycleStatus()])
          .then(([hooks, lifecycle]) => ({ hooks, lifecycle, lifecycleErrors: lifecycleErrors() }))
          .catch(() => ({ error: "hook_health_unavailable" })) : null;
        const { prefs, proposals } = store.read();
        const routing = await brokerService.readNotificationRouting?.().catch(() => null) ?? null;
        const attention = meshEnrollmentAttention(meshId, meshTrust?.enrollment.list() ?? []);
        json(response, 200, {
          notifications: { prefs, routing, attention },
          hooks: hookHealth,
          hosts: {
            localNodeId: nodeId, known: Object.keys(currentNodes()).length, trusted: peers(),
            enrollments: attention.map(({ enrollmentId: id, remoteCard, expiresAt }) => ({ id, remoteCard, expiresAt })),
          },
          accessRules: permissionRulesView(loadContinuationPolicy(policyPath), policyPath),
          principalPolicies: store.policies(),
          computerPolicy: store.computerPolicy(),
          pendingProposals: proposals.filter(proposal => proposal.state === "pending"),
        });
      } else if (method === "GET" && url.pathname === "/v1/hub/computer-policy") {
        json(response, 200, store.computerPolicy());
      } else if (computerPolicyWrite) {
        const patch = parseComputerPolicyChange(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const state = store.read();
        state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, patch);
        store.write(state);
        json(response, 200, state.computerPolicy);
      } else if (method === "POST" && url.pathname === "/v1/hub/computer-policy/evaluate") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const agent = body.agent === undefined ? "scout" : normalizeComputerPolicyAgent(body.agent);
        const capability = parseComputerPolicyCapability(body.capability);
        const local = body.local === undefined ? true : Boolean(body.local);
        const identityVerified = body.identityVerified === undefined ? true : Boolean(body.identityVerified);
        const current = store.computerPolicy();
        const effective = body.change === undefined
          ? current
          : applyComputerPolicyChange(current, parseComputerPolicyChange(body.change));
        json(response, 200, {
          ...evaluateComputerPolicy(effective, { agent, local, identityVerified }, capability),
          dryRun: true,
        });
      } else if (method === "GET" && url.pathname === "/v1/hub/notifications/prefs") {
        json(response, 200, store.read().prefs);
      } else if (prefsWrite) {
        const patch = notificationPatch(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const state = store.read();
        state.prefs = { ...state.prefs, ...patch };
        store.write(state);
        json(response, 200, state.prefs);
      } else if (method === "POST" && url.pathname === "/v1/hub/access/evaluate") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const subject = parsePolicyPrincipal(body.principal);
        const target = parsePrincipalAccessTarget(body.target);
        const policies = store.policies();
        const proposed = body.policy === undefined ? policies : applyPrincipalPolicy(policies, principalPolicyChange(body.policy));
        json(response, 200, { effect: evaluatePrincipalAccess(proposed, subject, target), dryRun: true });
      } else if (method === "GET" && url.pathname === "/v1/hub/proposals") {
        json(response, 200, { proposals: store.read().proposals });
      } else if (method === "POST" && url.pathname === "/v1/hub/proposals") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const change = hubChange(body.change);
        const proposalAllowed = () => isLocalReviewOperator(request) || (
          (!access.restricted() || change.kind === "principal-policy" || change.kind === "computer-policy")
          && access.permits({ action: "write", host: nodeId, resourceId: "hub/proposals" })
        );
        if (!proposalAllowed()) {
          json(response, 403, { error: "proposal_not_allowed" }); return true;
        }
        const rationale = typeof body.rationale === "string" ? body.rationale.trim() : "";
        if (!rationale || rationale.length > 2048) throw new Error("Provide a rationale of 1–2048 characters");
        if (body.requestId !== undefined && (typeof body.requestId !== "string" || body.requestId.length > 128)) throw new Error("Invalid requestId");
        const id = store.proposalId(change, rationale, String(body.requestId ?? ""), access.principal);
        const existing = store.read().proposals.find(proposal => proposal.id === id);
        if (body.dryRun === true) { json(response, 200, { change, preview: await preview(change) }); return true; }
        if (existing) { json(response, 200, existing); return true; }
        const proposal: HubProposal = { id, change, rationale, proposedBy: access.principal, preview: await preview(change), state: "pending" };
        const state = store.read();
        const duplicate = state.proposals.find(entry => entry.id === id);
        if (duplicate) { json(response, 200, duplicate); return true; }
        if (state.proposals.length >= 256) {
          const settled = state.proposals.findIndex(entry => entry.state !== "pending" && entry.state !== "applying");
          if (settled < 0) { json(response, 409, { error: "hub_proposal_limit" }); return true; }
          state.proposals.splice(settled, 1);
        }
        if (!proposalAllowed()) {
          json(response, 403, { error: "proposal_not_allowed" }); return true;
        }
        state.proposals.push(proposal);
        store.write(state);
        json(response, 201, proposal);
      } else if (decision) {
        let state = store.read();
        let proposal = state.proposals.find(entry => entry.id === decision[1]);
        if (!proposal) { notFound(response); return true; }
        const target = approve ? "approved" : "declined";
        if (proposal.state === target) { json(response, 200, proposal); return true; }
        if (proposal.state !== "pending") { json(response, 409, { error: "proposal_not_pending" }); return true; }
        const change = proposal.change;
        if (change.kind === "principal-policy") {
          // Preview, decision and active policy share one atomic file replacement.
          const current = principalPolicyPreview(state.principalPolicies, change);
          if (approve && JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed" }); return true;
          }
          if (approve) state.principalPolicies = applyPrincipalPolicy(state.principalPolicies, change);
          proposal.state = target;
          proposal.decidedBy = { kind: "local_operator" };
          store.write(state);
          json(response, 200, proposal); return true;
        }
        if (change.kind === "computer-policy") {
          const { kind: _, ...patch } = change;
          const current = computerPolicyPreview(state.computerPolicy, patch);
          if (approve && JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed" }); return true;
          }
          if (approve) state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, patch);
          proposal.state = target;
          proposal.decidedBy = { kind: "local_operator" };
          store.write(state);
          json(response, 200, proposal); return true;
        }
        if (target === "approved") {
          if (change.kind === "host-enroll") {
            // The operator compares the SAS out of band. Do not accept an
            // agent's rationale as proof or include the words in the proposal.
            const body = hubObject(await readRequestBody(request, { maxBytes: 4096 }));
            const words = meshTrust?.enrollment.list().find(entry => entry.id === change.enrollmentId && entry.state === "ready")?.sasWords;
            if (!words || JSON.stringify(words) !== JSON.stringify(body.sasWords)) {
              json(response, 409, { error: "enrollment_words_not_confirmed" }); return true;
            }
          }
          const current = change.kind === "hook-repair" ? await preview(change) : preview(change);
          state = store.read();
          proposal = state.proposals.find(entry => entry.id === decision[1])!;
          if (proposal.state !== "pending" || JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed", detail: "Refresh the preview and submit a new proposal." }); return true;
          }
          proposal.state = "applying";
          store.write(state);
          let failed = false;
          try {
            switch (change.kind) {
              case "notifications":
                state.prefs = { ...state.prefs, ...change.patch };
                store.write(state);
                break;
              case "access-rule":
                changeGlobalPermissionRule(change, policyPath, true);
                break;
              case "hook-repair":
                if ((await deps.harnessHooks!.apply(change.harness)).outcome === "skipped") throw new Error("Hook repair skipped");
                break;
              case "host-enroll":
                if (!approvePeerEnrollment(change.enrollmentId, change.tier)) throw new Error("Trust grant could not be persisted");
                break;
              case "host-revoke":
                if (!revokeHubPeer(change.keyId)) throw new Error("Peer unavailable");
                break;
              case "guest-revoke": {
                const grants = deps.guest?.grants;
                if (!grants) throw new Error("Guest grants unavailable");
                const revoked = grants.revoke(
                  change.grantId ? { grantId: change.grantId } : { requestId: change.requestId! },
                  Date.now(),
                );
                if (!revoked) throw new Error("Guest grant unavailable");
                // Transport stand-down is best-effort after durable revocation, matching
                // POST /v1/guest-grants/revoke so a reconciliation error never reports a
                // completed revocation as failed.
                await deps.guest?.onGuestGrantRevoked?.().catch(() => undefined);
                break;
              }
            }
          } catch {
            failed = true;
          }
          state = store.read();
          proposal = state.proposals.find(entry => entry.id === decision[1])!;
          proposal.state = failed ? "failed" : "approved";
          proposal.decidedBy = { kind: "local_operator" };
        } else {
          proposal.state = "declined";
          proposal.decidedBy = { kind: "local_operator" };
        }
        store.write(state);
        json(response, proposal.state === "failed" ? 409 : 200, proposal);
      } else {
        notFound(response);
      }
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }
  if (method === "GET" && url.pathname === "/v1/supervision-handoff") {
    const context = request.transportContext;
    if (!context || !["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    // Metadata only. No locator, store read, enrollment or ownership mutation.
    json(response, 200, productionHandoffReadiness()); return true;
  }

  return false;
}

type TrimControl = Pick<import("./memory-snapshot.js").MemoryTrim, "request">;

// A cooldown limits GC, not visibility. Always sample ownership afresh for
// authorized callers, including the supervisor's final check before SIGTERM.
export function withDrainReadiness(trim: TrimControl, read: () => {
  activeInvocations: number;
  activeFlights: number;
  activeTasks: number;
  liveChildProcesses: number;
  managedWebServer: boolean;
  pendingDispatches: number;
  pendingWrites: number;
}) {
  return {
    request(...args: Parameters<TrimControl["request"]>) {
      const result = trim.request(...args);
      if (result.status !== 200 && result.status !== 429) return result;
      const blockers = read();
      const safeToDrain = Object.values(blockers).every(value => value === 0 || value === false);
      const readiness = { pid: process.pid, safeToDrain, blockers };
      return "error" in result.body
        ? { status: result.status, body: { error: result.body.error, ...readiness } }
        : { status: result.status, body: { ...result.body, ...readiness } };
    },
  };
}

export async function handleOperatorDecisionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps, operatorActorId } = ctx.services;

  const decisionMatch = method === "GET" ? url.pathname.match(/^\/v1\/decisions\/([^/]+)$/) : null;
  if (url.pathname === "/v1/decisions" || url.pathname.startsWith("/v1/decisions/")) {
    // Operator asks are this machine's: the same fence as permission decisions.
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    const cards = deps.decisionCards;
    if (!cards) { json(response, 404, { error: "decision_cards_unavailable" }); return true; }
    try {
      if (method === "GET" && url.pathname === "/v1/decisions") {
        const state = url.searchParams.get("state") === "all" ? "all" : "open";
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        json(response, 200, { decisions: await cards.list({ state, ...(Number.isFinite(limit) ? { limit } : {}) }) });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/decisions/answer") {
        // Answering is the operator's act, as with permission and Ready decisions.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
        const body = await readRequestBody<{ id?: unknown; answer?: unknown; requestId?: unknown }>(request, { maxBytes: 16 * 1024 });
        if (typeof body.id !== "string" || typeof body.requestId !== "string" || !body.answer || typeof body.answer !== "object") {
          throw new DecisionAnswerError("id, requestId and answer are required");
        }
        json(response, 200, { ok: true, decision: await cards.answer({ id: body.id, requestId: body.requestId, answer: body.answer as never }) });
        return true;
      }
      if (decisionMatch) {
        const id = decodeURIComponent(decisionMatch[1]!);
        const view = await cards.view(id);
        if (!view) { json(response, 404, { error: "not_found", detail: `no operator ask ${id}` }); return true; }
        json(response, 200, { decision: view });
        return true;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof DecisionAnswerError) json(response, error.status, { error: message });
      else if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, error instanceof PermissionDeliveryUnconfirmedError ? 502 : 409, { error: message });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/memory/trim") {
    if (!deps.memoryTrim || !brokerAttributionRequiresOperator(request.transportContext)
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_admin_required" });
      return true;
    }
    const trimMode = typeof request.headers["x-openscout-trim-mode"] === "string"
      ? request.headers["x-openscout-trim-mode"].trim().toLowerCase()
      : undefined;
    const { status, body } = deps.memoryTrim.request(
      deps.isUnixRequest?.(request) === true,
      request.transportContext,
      trimMode === "gentle" ? { gentle: true } : undefined,
    );
    json(response, status, body);
    return true;
  }
  if (method === "GET" && (url.pathname === "/v1/memory/radar"
    || url.pathname === "/v1/mesh/memory/radar" || url.pathname === "/v1/mesh/memory/fetch")) {
    const send = (status: number, body: unknown) => jsonWithHeaders(response, status, body, { "cache-control": "no-store" });
    // Verify-warn may admit unsigned requests. Only a direct local caller may
    // fan out; neither a query flag nor a forwarded identity can opt a peer in.
    const fleet = url.pathname === "/v1/memory/radar";
    const context = request.transportContext;
    const local = context && ["loopback", "unix-socket"].includes(context.transport) && !context.peer;
    const peer = context?.transport === "remote" && context.peer?.keyId && context.peer.tier === "control";
    const site = request.headers["sec-fetch-site"];
    if ((!local && (fleet || !peer)) || context?.guest || context?.scoped
      || (fleet && site !== undefined && site !== "none")
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      send(403, { error: fleet ? "local_only" : "access_denied" }); return true;
    }
    const radar = deps.memoryRadar;
    if (!radar) { send(404, { error: "memory_radar_unavailable" }); return true; }
    const params = url.searchParams;
    if (["sinceCursor", "maxHeaders", "maxBytes", "fanoutTimeoutMs"].some(key => params.getAll(key).length > 1)) {
      send(400, { error: "invalid_memory_radar_query" }); return true;
    }
    const scope = params.get("scope");
    if (!isMemoryRadarScope(scope) || params.getAll("scope").length !== 1) {
      send(400, { error: "invalid_memory_radar_scope" }); return true;
    }
    try {
      if (url.pathname === "/v1/mesh/memory/fetch") {
        const pointer = params.get("pointer");
        if (!isMemoryRadarPointer(pointer) || params.getAll("pointer").length !== 1) {
          send(400, { error: "invalid_memory_radar_pointer" }); return true;
        }
        const payload = radar.localFetch({ scope, pointer });
        send(payload ? 200 : 404, payload ?? { error: "memory_not_found" });
        return true;
      }
      let query;
      try {
        const limit = (key: string) => {
          const value = params.get(key);
          if (value === null) return undefined;
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid limit");
          return Number(value);
        };
        query = radarQuery({ scope, sinceCursor: params.get("sinceCursor") ?? undefined,
          maxHeaders: limit("maxHeaders"), maxBytes: limit("maxBytes"), fanoutTimeoutMs: limit("fanoutTimeoutMs") });
      } catch { send(400, { error: "invalid_memory_radar_query" }); return true; }
      send(200, fleet ? await radar.fleetRadar(query) : radar.localRadar(query));
    } catch { send(503, { error: "memory_radar_failed" }); }
    return true;
  }
  if ((method === "GET" && url.pathname === "/v1/deputy/leases")
    || (method === "POST" && url.pathname === "/v1/deputy/evaluate")) {
    const send = (status: number, body: unknown) => jsonWithHeaders(response, status, body, { "cache-control": "no-store" });
    const site = request.headers["sec-fetch-site"];
    if (!isLocalReviewOperator(request) || (site !== undefined && site !== "none")) {
      send(403, { error: "operator_attribution_required" }); return true;
    }
    const evaluator = deps.deputyEvaluator;
    if (!evaluator) { send(404, { error: "deputy_evaluator_unavailable" }); return true; }
    let preview: DeputyRequest | undefined;
    if (method === "POST") {
      let body: unknown;
      try { body = await readRequestBody(request, { maxBytes: 8192 }); }
      catch (error) {
        response.setHeader?.("Cache-Control", "no-store");
        badRequest(response, error);
        return true;
      }
      const parsed = DeputyRequestSchema.safeParse(body);
      if (!parsed.success) { send(400, { error: "invalid_deputy_request" }); return true; }
      preview = parsed.data;
    } else if (url.searchParams.size) {
      send(400, { error: "invalid_deputy_leases_query" }); return true;
    }
    try {
      send(200, preview ? evaluator.preview(preview) : evaluator.listLeases());
    } catch (error) {
      console.warn(`[openscout-runtime] deputy policy read failed: ${error instanceof Error ? error.message : String(error)}`);
      send(503, { error: "deputy_rules_unavailable" });
    }
    return true;
  }
  const deputyLedgerAckMatch = method === "POST" ? url.pathname.match(/^\/v1\/deputy\/ledger\/([^/]+)\/ack$/) : null;
  if (url.pathname === "/v1/deputy/ledger" || url.pathname.startsWith("/v1/deputy/ledger/")) {
    // What was decided in the operator's place is the operator's to read: machine-local, operator only.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true;
    }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    const ledger = deps.deputyLedger;
    if (!ledger) { json(response, 404, { error: "deputy_ledger_unavailable" }); return true; }
    try {
      if (method === "GET" && url.pathname === "/v1/deputy/ledger") {
        const kind = url.searchParams.get("kind");
        if (kind && !(DEPUTY_LEDGER_KINDS as readonly string[]).includes(kind)) throw new DeputyLedgerError(`unknown kind ${kind}`, 400);
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
        json(response, 200, { entries: ledger.list({
          ...(kind ? { kind: kind as DeputyLedgerKind } : {}),
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(since) ? { since } : {}),
          ...(url.searchParams.get("unreviewed") === "true" ? { unreviewed: true } : {}),
        }) });
        return true;
      }
      if (deputyLedgerAckMatch) {
        const id = decodeURIComponent(deputyLedgerAckMatch[1]!);
        let note: string | undefined;
        try {
          ({ note } = await readValidatedRequestBody(request, DeputyAckSchema, { maxBytes: 8192 }));
        } catch (error) { badRequest(response, error); return true; }
        json(response, 200, { ok: true, entry: ledger.ack(id, operatorActorId, note) });
        return true;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof DeputyLedgerError ? error.status : 500, { error: message });
    }
    return true;
  }

  return false;
}

export async function handlePermissionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps, operatorActorId, runtime, currentAttributionSnapshot } = ctx.services;

  if (url.pathname === "/v1/permissions/history" || url.pathname === "/v1/permissions/history/rule" || url.pathname === "/v1/permissions/log" || url.pathname === "/v1/permissions/stats"
    || url.pathname === "/v1/permissions/advise"
    || url.pathname === "/v1/permissions/rules" || url.pathname === "/v1/permissions/rules/dry-run" || url.pathname === "/v1/permissions/mode"
    || url.pathname === "/v1/permissions/classifier" || url.pathname === "/v1/permissions/classifier/test") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true;
    }
    // The record holds every session's commands: only the operator reads it, as only the operator writes rules.
    // The rule view, mode, and classifier status hold no commands or raw secrets; they stay readable locally.
    if (url.pathname !== "/v1/permissions/rules" && url.pathname !== "/v1/permissions/mode" && url.pathname !== "/v1/permissions/classifier"
      && !brokerAttributionRequiresOperator(request.transportContext)) {
      json(response, 403, { error: "operator_attribution_required" }); return true;
    }
    const files = deps.permissionFiles ?? { policyPath: continuationPolicyPath(), auditPath: continuationAuditPath(), credentialsPath: classifierCredentialsPath() };
    const classifier = deps.permissionClassifier ?? new PermissionClassifier({
      policyPath: files.policyPath,
      credentialsPath: files.credentialsPath ?? classifierCredentialsPath(),
    });
    const number = (name: string) => {
      const value = Number(url.searchParams.get(name) ?? "");
      return url.searchParams.has(name) && Number.isFinite(value) ? value : undefined;
    };
    const text = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    try {
      if (method === "GET" && url.pathname === "/v1/permissions/history") {
        json(response, 200, permissionHistory(files, id => runtime.collaborationRecord(id), text("id"), text("after")));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/history/rule") {
        const input = await readRequestBody<{ id: string; version: string; project: string; rule: string }>(request, { maxBytes: 8192 });
        json(response, 200, saveHistoricalRule(input, files, id => runtime.collaborationRecord(id)));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/log") {
        const decision = text("decision");
        if (decision && !(PERMISSION_DECISIONS as readonly string[]).includes(decision)) throw new PermissionRuleError("decision must be approved, asked, denied, closed or answered");
        const query = {
          since: number("since"), until: number("until"), limit: number("limit"),
          decision: decision as PermissionLogQuery["decision"], agent: text("agent"), rule: text("rule"),
          tool: text("tool"), project: text("project"), via: text("via"), signal: text("signal"),
        };
        json(response, 200, { records: readPermissionLog(query, files.auditPath) });
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/stats") {
        json(response, 200, permissionStats({ since: number("since"), until: number("until"), agent: text("agent"), project: text("project") }, files.auditPath));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/advise") {
        json(response, 200, advisePermissions({
          since: number("since"),
          until: number("until"),
          minAsks: number("minAsks"),
          agent: text("agent"),
          project: text("project"),
          limit: number("limit"),
        }, loadContinuationPolicy(files.policyPath), files.auditPath, Date.now(), files.policyPath));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/rules") {
        json(response, 200, permissionRulesView(loadContinuationPolicy(files.policyPath), files.policyPath));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/rules/dry-run") {
        // Reads only: what a rule would have matched, and what would still win over it.
        json(response, 200, dryRunPermissionRule({
          list: text("list") as PermissionList, rule: text("rule") as string,
          ...(text("project") ? { project: text("project") } : {}), ...(number("since") !== undefined ? { since: number("since") } : {}),
        }, loadContinuationPolicy(files.policyPath), files.auditPath));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/rules") {
        // A rule changes what is answered for the operator: only the operator writes one, never an agent.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
        const body = await readRequestBody<{ list?: unknown; rule?: unknown; project?: unknown }>(request, { maxBytes: 8 * 1024 });
        json(response, 200, appendPermissionRule({
          list: body.list as PermissionList, rule: body.rule as string, ...(body.project !== undefined ? { project: body.project as string } : {}),
        }, files.policyPath, files.auditPath));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/mode") {
        json(response, 200, readPermissionMode(files.policyPath));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/mode") {
        // Turbo answers for the operator everywhere no rule covers: only the operator sets it.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
        const body = await readRequestBody<{ mode?: unknown; autoApplyDelayMs?: unknown; jevClassifier?: unknown }>(request, { maxBytes: 1024 });
        json(response, 200, setPermissionMode({
          ...(body?.mode !== undefined ? { mode: body.mode } : {}),
          ...(body?.autoApplyDelayMs !== undefined ? { autoApplyDelayMs: body.autoApplyDelayMs } : {}),
          ...(body?.jevClassifier !== undefined ? { jevClassifier: body.jevClassifier } : {}),
        }, files.policyPath, files.auditPath));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/classifier") {
        json(response, 200, classifier.status());
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/classifier") {
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
        const body = await readRequestBody<{
          enabled?: unknown;
          provider?: unknown;
          model?: unknown;
          endpoint?: unknown;
          apiKey?: unknown;
          clearKey?: unknown;
          keyProvider?: unknown;
        }>(request, { maxBytes: 4 * 1024 });
        setPermissionClassifierConfig(body ?? {}, {
          policyPath: files.policyPath,
          auditPath: files.auditPath,
          credentialsPath: files.credentialsPath ?? classifierCredentialsPath(),
        });
        classifier.resetHealth();
        json(response, 200, classifier.status());
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/classifier/test") {
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
        const body = await readRequestBody<{ provider?: unknown; model?: unknown; endpoint?: unknown; apiKey?: unknown }>(request, { maxBytes: 4 * 1024 });
        const result = await classifier.test({
          ...(isClassifierProviderSelection(body?.provider) ? { provider: body.provider } : {}),
          ...(typeof body?.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
          ...(typeof body?.endpoint === "string" && body.endpoint.trim() ? { endpoint: body.endpoint.trim() } : {}),
          ...(typeof body?.apiKey === "string" && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
        });
        json(response, 200, result);
        return true;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      json(response, error instanceof PermissionRuleError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }
  const chainRevokeMatch = method === "POST" ? url.pathname.match(/^\/v1\/permissions\/chains\/([^/]+)\/revoke$/) : null;
  const chainStopMatch = method === "POST" ? url.pathname.match(/^\/v1\/permissions\/chains\/([^/]+)\/stop$/) : null;
  const chainActionMatch = chainRevokeMatch ?? chainStopMatch;
  const chainList = method === "GET" && url.pathname === "/v1/permissions/chains";
  const chainGrant = method === "POST" && url.pathname === "/v1/permissions/chains";
  if (chainActionMatch || chainList || chainGrant) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true;
    }
    // A chain grant answers for the operator: only the operator makes, reads or ends one.
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    const chains = deps.permissionChains;
    if (!chains) { json(response, 503, { error: "chain grants are not available on this runtime" }); return true; }
    const policyPath = deps.permissionFiles?.policyPath ?? continuationPolicyPath();
    const auditPath = deps.permissionFiles?.auditPath ?? continuationAuditPath();
    try {
      if (chainList) {
        const view = chains.view();
        const now = Date.now();
        json(response, 200, { grants: readChainGrants(policyPath).map((grant) => {
          const ended = chainGrantEndedReason(grant, view, now);
          return { ...grant, active: ended === null, ...(ended ? { endedReason: ended } : { members: chainMembers(grant, view) }) };
        }) });
        return true;
      }
      if (chainGrant) {
        const body = await readRequestBody<{ agent?: unknown; level?: unknown; forMs?: unknown; session?: unknown }>(request, { maxBytes: 2048 });
        const reference = typeof body.agent === "string" ? body.agent.trim() : "";
        if (!reference) throw new PermissionRuleError("agent is required");
        const agent = chains.resolveAgent(reference);
        if (!agent) { json(response, 404, { error: `no agent or session matches ${reference}` }); return true; }
        if (body.forMs !== undefined && (typeof body.forMs !== "number" || !Number.isFinite(body.forMs) || body.forMs <= 0)) {
          throw new PermissionRuleError("forMs must be a positive number of milliseconds");
        }
        // Bound to the orchestrator's session unless the operator asks for the grant to outlive it.
        const sessionId = body.session === false ? undefined : agent.sessionId;
        json(response, 200, { grant: grantChain({
          agentId: agent.agentId, level: body.level, grantedBy: operatorActorId,
          ...(sessionId ? { sessionId } : {}),
          ...(typeof body.forMs === "number" ? { expiresAt: Date.now() + body.forMs } : {}),
        }, policyPath, auditPath) });
        return true;
      }
      const id = chainActionMatch![1]!;
      const action = chainStopMatch ? "stop" : "revoke";
      // Revoke first: nothing in the chain is approved automatically after this line.
      const grant = revokeChain({ id: decodeURIComponent(id), revokedBy: operatorActorId, stopped: action === "stop" }, policyPath, auditPath);
      if (action === "revoke") { json(response, 200, { grant }); return true; }
      json(response, 200, { grant, ...await chains.stop(grant) });
    } catch (error) {
      json(response, error instanceof PermissionRuleError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/desktop") {
    if (!isLocalReviewOperator(request)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    if (!deps.reportPermissionDesktop) { json(response, 503, { error: "unavailable" }); return true; }
    try {
      const report = parsePermissionDesktopReport(await readRequestBody(request, { maxBytes: 2048 }));
      if (!report) { json(response, 400, { error: "invalid_desktop_report" }); return true; }
      deps.reportPermissionDesktop(report);
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      json(response, 400, { error: "invalid_desktop_report" });
    }
    return true;
  }
  if (method === "GET" && url.pathname === "/v1/permissions/pending") {
    // Any local agent may see what it waits on, as with /v1/decisions. Only the operator answers.
    const context = request.transportContext;
    if (context?.transport === "remote" || context?.guest || context?.scoped || context?.peer
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true;
    }
    if (!deps.permissionService) { json(response, 404, { error: "permissions_unavailable" }); return true; }
    json(response, 200, { permissions: pendingPermissionsView(deps.permissionService.listPending(), {
      id: url.searchParams.get("id")?.trim() || undefined,
      sessionId: url.searchParams.get("sessionId")?.trim() || undefined,
    }) });
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/hold") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    try {
      const body = await readRequestBody<{ requestId?: unknown; version?: unknown }>(request, { maxBytes: 2048 });
      if (typeof body.requestId !== "string" || !body.requestId) throw new Error("requestId is required");
      if (!deps.permissionService) throw new Error("Permission decisions are unavailable");
      const held = await deps.permissionService.hold(body.requestId, typeof body.version === "string" ? body.version : undefined);
      json(response, 200, held);
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, 409, { error: message, outcome: "refused" });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/decide") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    try {
      const body = await readRequestBody<{ requestId?: unknown; version?: unknown; decision?: unknown; via?: unknown }>(request);
      if (typeof body.requestId !== "string" || typeof body.version !== "string"
        || !["once", "project", "user", "deny"].includes(String(body.decision))) throw new Error("requestId, version, and decision (once/project/user/deny) are required");
      if (!deps.permissionService) throw new Error("Permission decisions are unavailable");
      const attribution = brokerAttributionFor({ claimedActorId: "operator", context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      await deps.permissionService.decide(body.requestId, body.version, body.decision as "once" | "project" | "user" | "deny", undefined, attribution,
        permissionAnswerVia(body.via));
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, error instanceof PermissionDeliveryUnconfirmedError ? 502 : 409, { error: message, outcome: error instanceof PermissionDeliveryUnconfirmedError ? "unconfirmed" : "refused" });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/cloud-steer-approvals") {
    if (ctx.localCallerRefused()) { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    if (!deps.cloudSteerApprovals) { json(response, 503, { error: "cloud_steer_approvals_unavailable" }); return true; }
    try {
      const body = await readRequestBody<{ requesterId?: unknown; sessionId?: unknown; prompt?: unknown; ttlMs?: unknown }>(request);
      if (typeof body.requesterId !== "string" || typeof body.sessionId !== "string" || typeof body.prompt !== "string"
        || (body.ttlMs !== undefined && typeof body.ttlMs !== "number")) {
        throw new CloudSteerApprovalError("requesterId, sessionId and prompt are required; ttlMs is a number of milliseconds.");
      }
      const attribution = brokerAttributionFor({ claimedActorId: "operator", context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      json(response, 201, { approval: deps.cloudSteerApprovals.mint(
        { requesterId: body.requesterId, sessionId: body.sessionId, prompt: body.prompt }, attribution, body.ttlMs) });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/native/output") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (!deps.toolOutput) { json(response, 404, { error: "tool_output_unsupported" }); return true; }
    const body = await readRequestBody<{ harness?: unknown; sessionId?: unknown; cwd?: unknown; toolName?: unknown; output?: unknown }>(request, { maxBytes: 512 * 1024 });
    if (typeof body.harness !== "string" || typeof body.sessionId !== "string" || !body.sessionId || typeof body.cwd !== "string" || typeof body.output !== "string") {
      json(response, 400, { error: "harness, sessionId, cwd and output are required" }); return true;
    }
    json(response, 200, deps.toolOutput({
      harness: body.harness, sessionId: body.sessionId, cwd: body.cwd, output: body.output.slice(0, 256 * 1024),
      ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
    }));
    return true;
  }
  if (method === "POST" && (url.pathname === "/v1/permissions/native" || url.pathname === "/v1/permissions/native/wait")) {
    // Only a hook on this machine opens or waits on a native session's request.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const native = deps.nativePermissions;
    if (!native) { json(response, 404, { error: "native_permissions_unsupported" }); return true; }
    try {
      if (url.pathname.endsWith("/wait")) {
        const body = await readRequestBody<{ requestId?: unknown; waitMs?: unknown }>(request, { maxBytes: 1024 });
        if (typeof body.requestId !== "string" || !body.requestId) throw new NativePermissionAskError("requestId is required");
        const waitMs = typeof body.waitMs === "number" && Number.isFinite(body.waitMs) ? body.waitMs : 0;
        expectResponseWait(response, waitMs);
        json(response, 200, await native.wait(body.requestId, waitMs));
      } else {
        const body = await readRequestBody<NativePermissionAsk>(request, { maxBytes: NATIVE_PERMISSION_BODY_LIMIT_BYTES });
        json(response, 200, await native.open(body));
      }
    } catch (error) {
      if (error instanceof NativePermissionAskError) badRequest(response, error);
      else json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  return false;
}

export async function handleHookAndAttentionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const { deps, nodeId } = ctx.services;

  if ((method === "POST" && url.pathname === "/v1/lifecycle/raw") || (method === "GET" && url.pathname === "/v1/lifecycle/tail")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.transportContext?.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    if (method === "GET") { json(response, 200, { events: lifecycleTail() }); return true; }
    const resolved = resolveRawLifecycle(url.searchParams.get("harness"), url.searchParams.get("point"), nodeId);
    const meta = hookMetaFromHeaders(request.headers);
    // Read the whole body before answering: a response that ends first can discard it.
    // Whatever happens, the hook gets 204 and the dispatch runs after the reply.
    let input: unknown = null, inputError: unknown;
    try { input = await readRequestBody<unknown>(request, { maxBytes: 1024 * 1024 }); } catch (error) { inputError = error; }
    try { response.writeHead(204); response.end(); } catch { /* the hook already left */ }
    if (resolved) {
      void onLifecycle({ ...resolved, input, nodeId, ...(meta ? { meta } : {}), ...(inputError !== undefined ? { inputError } : {}) })
        .catch(error => { try { console.error("[lifecycle] ingress failure", error); } catch { /* ignore */ } });
    }
    return true;
  }
  if ((method === "GET" && url.pathname === "/v1/hooks")
    || (method === "POST" && (url.pathname === "/v1/hooks/apply" || url.pathname === "/v1/hooks/remove"))) {
    // Harness settings belong to this machine's login: only a local CLI edits them.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.transportContext?.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const hooks = deps.harnessHooks;
    if (!hooks) { json(response, 404, { error: "harness_hooks_unsupported" }); return true; }
    try {
      const parseHarness = (raw: unknown): HookHarness | undefined => {
        if (raw === undefined || raw === null || raw === "") return undefined;
        if (isHookHarness(raw)) return raw;
        throw new HarnessHooksError(`Unknown hook harness: ${String(raw)}`, "settings-unreadable");
      };
      if (method === "GET") {
        const harness = parseHarness(url.searchParams.get("harness"));
        json(response, 200, {
          hooks: harness ? await hooks.status(harness) : await hooks.status(),
          lifecycle: await hooks.lifecycleStatus(harness),
          lifecycleErrors: lifecycleErrors().filter(error => !harness || error.harness === harness),
        });
      } else {
        const body = await readRequestBody<{ harness?: unknown; dryRun?: unknown }>(request, { maxBytes: 1024 });
        const harness = parseHarness(body?.harness);
        const options = { dryRun: body?.dryRun === true };
        json(response, 200, url.pathname.endsWith("/apply")
          ? await hooks.apply(harness, options)
          : await hooks.remove(harness, options));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof HarnessHooksError ? 409 : 500, {
        error: message, ...(error instanceof HarnessHooksError ? { code: error.code } : {}),
      });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/tasks/notify") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    try {
      const body = await readRequestBody<{ ref?: unknown; notify?: unknown; actorId?: unknown }>(request);
      if (typeof body.ref !== "string" || !body.ref.trim() || typeof body.notify !== "boolean") throw new TaskReadyError(400, "ref and notify (boolean) are required");
      if (!deps.taskReady) throw new TaskReadyError(503, "Ready is unavailable");
      const actorId = attributedActorId(typeof body.actorId === "string" ? body.actorId : undefined);
      json(response, 200, await deps.taskReady.setNotify({ ref: body.ref.trim(), notify: body.notify, actorId }));
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      json(response, error instanceof TaskReadyError ? error.status : 404, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/tasks/ready/decide") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    try {
      const body = await readRequestBody<{ ref?: unknown; decision?: unknown; requestId?: unknown }>(request);
      if (typeof body.ref !== "string" || !body.ref.trim() || !isTaskReadyDecision(body.decision)) throw new TaskReadyError(400, "ref and decision (done/continue/hold) are required");
      if (!deps.taskReady) throw new TaskReadyError(503, "Ready is unavailable");
      json(response, 200, await deps.taskReady.decide({ ref: body.ref.trim(), decision: body.decision, actorId: "operator",
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}) }));
    } catch (error) {
      if (error instanceof RunDoneRefused) { badRequest(response, error); return true; }
      json(response, error instanceof TaskReadyError ? error.status : 409, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/operator-requests/dismiss") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return true; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return true; }
    try {
      const body = await readRequestBody<{ requestId?: unknown }>(request);
      if (typeof body.requestId !== "string" || !body.requestId) throw new Error("requestId is required");
      if (!deps.permissionService) throw new Error("Dismissing requests is unavailable");
      await deps.permissionService.dismiss(body.requestId);
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended" });
      else json(response, 409, { error: message, outcome: "refused" });
    }
    return true;
  }

  return false;
}

export async function handleNativeAttentionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { nodeId, runtime } = ctx.services;

  // Generic native-owner control only. Room policy/state/loop remains in scout-listening.
  if (url.pathname === "/v1/native-session-attention" && method === "POST") {
    if (request.transportContext?.transport === "remote" || request.headers["x-openscout-forwarded-node-id"]
      || request.headers.origin) { json(response, 403, { error: "machine_local_only" }); return true; }
    try {
      const input = await readRequestBody<any>(request, { maxBytes: 8192, requireJsonContentType: true });
      const endpoint = typeof input?.endpointId === "string" ? runtime.peek?.().endpoints[input.endpointId] : undefined;
      if (!endpoint || endpoint.nodeId !== nodeId) { json(response, 200, { state: "unknown" }); return true; }
      if (input.action !== undefined && (!["revive", "steer"].includes(input.action)
        || typeof input.sessionId !== "string" || typeof input.token !== "string"
        || typeof input.prompt !== "string" || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 4096)) {
        json(response, 400, { error: "invalid_native_input" }); return true;
      }
      const { nativeSessionAttention } = await import("./native-session-attention.js");
      json(response, 200, await nativeSessionAttention(endpoint, input.action === undefined ? undefined : input, () => {
        const current = runtime.peek?.().endpoints[input.endpointId];
        return !!current && current.nodeId === nodeId && current.agentId === endpoint.agentId
          && current.sessionId === endpoint.sessionId && current.transport === endpoint.transport
          && current.metadata?.agentName === endpoint.metadata?.agentName
          && current.metadata?.runtimeInstanceId === endpoint.metadata?.runtimeInstanceId
          && current.metadata?.runtimeSessionId === endpoint.metadata?.runtimeSessionId
          && current.metadata?.definitionId === endpoint.metadata?.definitionId
          && !current.pane && current.metadata?.placement === "background"
          && !["stopped", "superseded"].includes(current.state)
          && !hasRetiredEndpointRegistration(current);
      }));
    } catch { json(response, 503, { error: "native_submission_unknown" }); }
    return true;
  }

  return false;
}
