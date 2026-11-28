import { z } from "zod";
import { DESK_CONDUIT_LIMITS } from "@openscout/protocol";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, readRequestBody } from "./broker-http-helpers.js";
import { DeskStoreError, type BrokerDeskStore } from "./broker-desk-store.js";

const calloutActionSchema = z.object({
  label: z.string().min(1).max(32),
  sessionId: z.string().min(1).max(200).optional(),
  url: z.string().min(1).max(1024).optional(),
  expandZone: z.enum(["decisions", "search"]).optional(),
}).strict();

const calloutSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  source: z.string().min(1).max(64).optional(),
  text: z.string().min(1).max(DESK_CONDUIT_LIMITS.maxCalloutTextChars * 2).optional(),
  tone: z.enum(["warm", "atc", "info", "alert"]).optional(),
  ttlMs: z.number().int().min(DESK_CONDUIT_LIMITS.minCalloutTtlMs).max(DESK_CONDUIT_LIMITS.maxCalloutTtlMs).optional(),
  speak: z.boolean().optional(),
  action: calloutActionSchema.optional(),
  clear: z.boolean().optional(),
}).strict();

const looseEndSchema = z.object({
  key: z.string().min(1).max(200),
  source: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(DESK_CONDUIT_LIMITS.maxLooseEndTitleChars * 2).optional(),
  subtitle: z.string().max(DESK_CONDUIT_LIMITS.maxSubtitleChars * 2).optional(),
  project: z.string().max(80).optional(),
  at: z.number().int().positive().optional(),
  url: z.string().max(1024).optional(),
  sessionId: z.string().max(200).optional(),
  cleared: z.boolean().optional(),
  clear: z.boolean().optional(),
}).strict();

export interface DeskHttpDeps {
  store?: BrokerDeskStore;
  onChanged?: (change: { kind: "callout" | "looseEnd"; source?: string; key?: string }) => void;
}

/**
 * `GET /v1/desk`, `POST /v1/desk/callout`, and `POST /v1/desk/loose-end`.
 * Local callers only: routines and local hooks publish Desk signals here;
 * paired mobile devices read them through the encrypted pairing bridge.
 */
export async function handleDeskRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: DeskHttpDeps,
): Promise<boolean> {
  const method = request.method ?? "GET";
  const isRead = method === "GET" && url.pathname === "/v1/desk";
  const isCallout = method === "POST" && url.pathname === "/v1/desk/callout";
  const isLooseEnd = method === "POST" && url.pathname === "/v1/desk/loose-end";
  if (!isRead && !isCallout && !isLooseEnd) return false;

  try {
    const transport = request.transportContext;
    if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped) {
      throw new DeskStoreError("desk_forbidden", 403);
    }
    if (!isRead && request.headers.origin) {
      throw new DeskStoreError("desk_forbidden", 403);
    }
    const store = deps.store;
    if (!store) throw new DeskStoreError("desk_unavailable", 503);

    if (isRead) {
      json(response, 200, store.snapshot());
      return true;
    }

    const body = await readRequestBody(request, { maxBytes: 16_384, requireJsonContentType: true });

    if (isCallout) {
      const parsed = calloutSchema.safeParse(body);
      if (!parsed.success) throw new DeskStoreError("invalid_desk_callout");
      if (parsed.data.clear) {
        const result = store.clearCallout({ id: parsed.data.id, source: parsed.data.source });
        if (result.removed > 0) deps.onChanged?.({ kind: "callout", source: parsed.data.source });
        json(response, 200, { ok: true, cleared: true, removed: result.removed });
        return true;
      }
      if (!parsed.data.text) throw new DeskStoreError("callout_text_required");
      const callout = store.publishCallout({
        id: parsed.data.id,
        source: parsed.data.source,
        text: parsed.data.text,
        tone: parsed.data.tone,
        ttlMs: parsed.data.ttlMs,
        speak: parsed.data.speak,
        action: parsed.data.action,
      });
      deps.onChanged?.({ kind: "callout", source: callout.source, key: callout.id });
      json(response, 201, { ok: true, callout });
      return true;
    }

    const parsed = looseEndSchema.safeParse(body);
    if (!parsed.success) throw new DeskStoreError("invalid_desk_loose_end");
    const shouldClear = parsed.data.clear === true || parsed.data.cleared === true;
    const result = store.upsertLooseEnd({
      key: parsed.data.key,
      source: parsed.data.source,
      title: parsed.data.title,
      subtitle: parsed.data.subtitle,
      project: parsed.data.project,
      at: parsed.data.at,
      url: parsed.data.url,
      sessionId: parsed.data.sessionId,
      cleared: shouldClear,
    });
    deps.onChanged?.({ kind: "looseEnd", source: parsed.data.source, key: parsed.data.key });
    json(response, shouldClear ? 200 : 201, {
      ok: true,
      ...(result.looseEnd ? { looseEnd: result.looseEnd } : { cleared: true, removed: result.removed }),
    });
  } catch (error) {
    const known = error instanceof DeskStoreError;
    json(response, known ? error.status : 400, {
      error: known ? error.message : "desk_request_failed",
    });
  }
  return true;
}
