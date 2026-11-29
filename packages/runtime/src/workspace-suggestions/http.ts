/**
 * Machine-local, operator-only HTTP routes for the workspace suggestion box:
 *   GET  /v1/workspace/status
 *   GET  /v1/workspace/suggestions
 *   POST /v1/workspace/ingest
 *   POST /v1/workspace/suggestions/:id/dismiss
 *   POST /v1/workspace/suggestions/:id/copied
 *   POST /v1/workspace/suggestions/:id/steer
 */

import {
  WORKSPACE_SUGGESTION_LIMITS,
  WORKSPACE_SUGGESTION_STATUSES,
  type WorkspaceSuggestionStatus,
} from "@openscout/protocol";
import { brokerAttributionRequiresOperator } from "../broker-attribution.js";
import { json, readRequestBody } from "../broker-http-helpers.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import type { RawWorkspaceInboundInput } from "./extract.js";
import type { WorkspaceSuggestionService } from "./service.js";
import { WorkspaceSuggestionConflictError, WorkspaceSuggestionNotFoundError } from "./store.js";

export interface WorkspaceSuggestionsHttpDeps {
  service?: WorkspaceSuggestionService;
}

const ACTION_PATH_RE = /^\/v1\/workspace\/suggestions\/([^/]+)\/(dismiss|copied|steer)$/;

export async function handleWorkspaceSuggestionRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: WorkspaceSuggestionsHttpDeps,
): Promise<boolean> {
  const method = request.method ?? "GET";
  const isStatus = method === "GET" && url.pathname === "/v1/workspace/status";
  const isList = method === "GET" && url.pathname === "/v1/workspace/suggestions";
  const isIngest = method === "POST" && url.pathname === "/v1/workspace/ingest";
  const actionMatch = method === "POST" ? url.pathname.match(ACTION_PATH_RE) : null;

  if (!isStatus && !isList && !isIngest && !actionMatch) return false;

  const transport = request.transportContext;
  if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped) {
    json(response, 403, { error: "forbidden", detail: "route is machine-local" });
    return true;
  }
  if (!isStatus && !isList && request.headers.origin) {
    json(response, 403, { error: "forbidden", detail: "cross-origin write refused" });
    return true;
  }
  if (!brokerAttributionRequiresOperator(transport)) {
    json(response, 403, { error: "operator_attribution_required" });
    return true;
  }

  const service = deps.service;
  if (!service) {
    json(response, 503, { error: "workspace_suggestions_unavailable" });
    return true;
  }

  try {
    if (isStatus) {
      json(response, 200, service.status());
      return true;
    }

    if (isList) {
      const rawStatus = url.searchParams.get("status")?.trim();
      if (rawStatus && !(WORKSPACE_SUGGESTION_STATUSES as readonly string[]).includes(rawStatus)) {
        json(response, 400, { error: "invalid_status" });
        return true;
      }
      const rawLimit = Number(url.searchParams.get("limit") ?? "");
      const limit = url.searchParams.has("limit") && Number.isFinite(rawLimit) ? rawLimit : undefined;
      json(response, 200, {
        suggestions: service.list({
          ...(rawStatus ? { status: rawStatus as WorkspaceSuggestionStatus } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      });
      return true;
    }

    if (isIngest) {
      const body = await readRequestBody<RawWorkspaceInboundInput>(request, {
        maxBytes: WORKSPACE_SUGGESTION_LIMITS.maxMimeResponseBytes,
        requireJsonContentType: true,
      });
      if (!body || typeof body !== "object" || (body.source !== "gmail" && body.source !== "google-chat")) {
        json(response, 400, { error: "invalid_workspace_inbound_item" });
        return true;
      }
      const outcome = await service.ingest(body);
      json(response, outcome.status === "suggested" ? 201 : 200, outcome);
      return true;
    }

    if (actionMatch) {
      const id = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2] as "dismiss" | "copied" | "steer";
      const body = await readRequestBody<{ version?: unknown; note?: unknown }>(request, {
        maxBytes: 16_384,
        requireJsonContentType: true,
      });
      if (typeof body.version !== "string" || !body.version.trim()) {
        json(response, 400, { error: "version_required" });
        return true;
      }
      if (action === "dismiss") {
        json(response, 200, { ok: true, suggestion: service.dismiss(id, body.version.trim()) });
        return true;
      }
      if (action === "copied") {
        json(response, 200, { ok: true, suggestion: service.markCopied(id, body.version.trim()) });
        return true;
      }
      if (typeof body.note !== "string" || !body.note.trim()) {
        json(response, 400, { error: "steering_note_required" });
        return true;
      }
      const revised = await service.steer(id, body.version.trim(), body.note);
      json(response, 201, { ok: true, suggestion: revised });
      return true;
    }
  } catch (error) {
    if (error instanceof WorkspaceSuggestionNotFoundError) {
      json(response, 404, { error: error.message });
      return true;
    }
    if (error instanceof WorkspaceSuggestionConflictError) {
      json(response, 409, { error: error.message });
      return true;
    }
    json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    return true;
  }

  return false;
}
