import { z } from "zod";
import { SCOUT_TRACKER_LIMITS } from "@openscout/protocol";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, readRequestBody } from "./broker-http-helpers.js";
import { TrackerError, type TrackerRunner } from "./tracker-runner.js";

const probeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("gh-run"),
    repo: z.string().min(3).max(200),
    runId: z.number().int().positive().optional(),
    workflow: z.string().min(1).max(200).optional(),
    branch: z.string().min(1).max(200).optional(),
    tag: z.string().min(1).max(200).optional(),
  }).strict(),
  z.object({
    kind: z.literal("gh-pr"),
    repo: z.string().min(3).max(200),
    pr: z.number().int().positive(),
  }).strict(),
  z.object({
    kind: z.literal("npm"),
    package: z.string().min(1).max(214),
    version: z.string().min(1).max(64),
  }).strict(),
  z.object({
    kind: z.literal("http"),
    url: z.string().min(8).max(2048),
    expectStatus: z.number().int().min(100).max(599).optional(),
    expectBodyContains: z.string().min(1).max(256).optional(),
    failStatus: z.number().int().min(100).max(599).optional(),
  }).strict(),
]);

const callbackSchema = z.object({
  post: z.boolean().optional(),
  notifyDesk: z.boolean().optional(),
  wakeAgent: z.string().min(1).max(256).optional(),
  wakeOn: z.enum(["on_failure", "on_success", "always", "defer_success"]).optional(),
}).strict();

const createSchema = z.object({
  title: z.string().min(1).max(SCOUT_TRACKER_LIMITS.maxTitleChars).optional(),
  probe: probeSchema,
  callback: callbackSchema.optional(),
  intervalMs: z.number().int().min(SCOUT_TRACKER_LIMITS.minIntervalMs).optional(),
  timeoutMs: z.number().int().positive().max(SCOUT_TRACKER_LIMITS.maxTimeoutMs).optional(),
  graceMs: z.number().int().nonnegative().optional(),
  ownerId: z.string().min(1).max(256).optional(),
  recordId: z.string().trim().min(1).max(256).optional(),
  currentDirectory: z.string().min(1).max(4096).optional(),
}).strict();

export type TrackerHttpDeps = { runner?: TrackerRunner };

/**
 * `GET /v1/trackers`, `GET /v1/trackers/:id`, `POST /v1/trackers`, and
 * `POST /v1/trackers/:id/cancel`. Local callers only.
 */
export async function handleTrackerRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: TrackerHttpDeps,
): Promise<boolean> {
  const method = request.method ?? "GET";
  const cancel = method === "POST" ? url.pathname.match(/^\/v1\/trackers\/([^/]+)\/cancel$/) : null;
  const show = method === "GET" ? url.pathname.match(/^\/v1\/trackers\/([^/]+)$/) : null;
  const create = method === "POST" && url.pathname === "/v1/trackers";
  const list = method === "GET" && url.pathname === "/v1/trackers";
  if (!create && !list && !show && !cancel) return false;
  try {
    const transport = request.transportContext;
    if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped) {
      throw new TrackerError("tracker_forbidden", 403);
    }
    if ((create || cancel) && request.headers.origin) {
      throw new TrackerError("tracker_forbidden", 403);
    }
    const runner = deps.runner;
    if (!runner) throw new TrackerError("trackers_unavailable", 503);
    if (list) {
      const liveOnly = url.searchParams.get("live") === "1" || url.searchParams.get("live") === "true";
      json(response, 200, { trackers: runner.list({ liveOnly }) });
    } else if (show) {
      const tracker = runner.get(decodeURIComponent(show[1]!));
      if (!tracker) throw new TrackerError("tracker_not_found", 404);
      json(response, 200, { tracker });
    } else if (create) {
      const parsed = createSchema.safeParse(await readRequestBody(request, { maxBytes: 16_384, requireJsonContentType: true }));
      if (!parsed.success) throw new TrackerError("invalid_tracker_request");
      json(response, 201, { tracker: await runner.create(parsed.data) });
    } else {
      json(response, 200, { tracker: await runner.cancel(decodeURIComponent(cancel![1]!)) });
    }
  } catch (error) {
    const known = error instanceof TrackerError;
    json(response, known ? error.status : 400, { error: known ? error.message : "tracker_failed" });
  }
  return true;
}
