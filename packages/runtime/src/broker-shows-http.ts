import { open, realpath } from "node:fs/promises";
import { z } from "zod";
import { type TurnCredentialClaims, buildShowUrl, SHOW_AUDIENCES, SHOW_LIMITS, validateCheckpoint } from "@openscout/protocol";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { BrokerHttpRequestError, json, readRequestBody, senderUnverified } from "./broker-http-helpers.js";
import { BrokerShowStore, ShowError } from "./broker-show-store.js";
import { attributedCaller, CallerMismatchError, callerSchema, resolveCallerSession } from "./broker-posts-http.js";

const visibilitySchema = z.object({ removed: z.boolean(), dryRun: z.boolean().optional() }).strict();
const inputSchema = z.object({
  path: z.string().min(1).max(4096).optional(),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(SHOW_LIMITS.maxPacketFiles).optional(),
  checkpoint: z.unknown().optional(),
  title: z.string().max(SHOW_LIMITS.titleCharacters).optional(),
  caption: z.string().max(SHOW_LIMITS.captionCharacters).optional(),
  questions: z.array(z.string().min(1).max(SHOW_LIMITS.questionCharacters)).max(SHOW_LIMITS.maxQuestions).optional(),
  audience: z.enum(SHOW_AUDIENCES).optional(),
  // Reuse it on a retry after an uncertain response; a repeat returns the first show with 200.
  requestId: z.string().trim().min(1).max(SHOW_LIMITS.requestIdCharacters).optional(),
  caller: callerSchema,
}).strict().refine(v => Boolean(v.path || v.paths?.length || v.checkpoint !== undefined), { message: "path_or_paths_or_checkpoint_required" });

function resolveShowWebOrigin(deps: ShowHttpDeps): string | undefined {
  return deps.webOrigin?.() ?? process.env.OPENSCOUT_WEB_URL ?? process.env.SCOUT_WEB_URL;
}

export function showByteRange(value: string | undefined, size: number): [number, number] | undefined {
  if (value === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) throw new ShowError("show_range_unsatisfiable", 416);
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) throw new ShowError("show_range_unsatisfiable", 416);
  return [start, end];
}

export type ShowHttpDeps = {
  verifyTurnCredential?: (credential: unknown) => TurnCredentialClaims;
  store?: BrokerShowStore;
  snapshot: () => Pick<RuntimeSnapshot, "agents" | "endpoints">;
  webOrigin?: () => string | undefined;
  /** Ids of person actors, so an unproven claim of one is refused. */
  personActorIds?: () => ReadonlySet<string>;
};

let streams = 0;

export async function handleShowRoute(request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike, url: URL, deps: ShowHttpDeps): Promise<boolean> {
  const method = request.method ?? "GET";
  const create = method === "POST" && url.pathname === "/v1/shows";
  const list = method === "GET" && url.pathname === "/v1/shows";
  const capability = method === "GET" && url.pathname === "/v1/shows/capability";
  const events = method === "GET" && url.pathname === "/v1/shows/events";
  const visibility = method === "POST" ? url.pathname.match(/^\/v1\/shows\/([^/]+)\/visibility$/) : null;
  const bytesMatch = method === "GET" ? url.pathname.match(/^\/v1\/shows\/([^/]+)\/bytes$/) : null;
  const rawDetailMatch = method === "GET" ? url.pathname.match(/^\/v1\/shows\/([^/]+)$/) : null;
  const detailMatch = rawDetailMatch && rawDetailMatch[1] !== "capability" && rawDetailMatch[1] !== "events" ? rawDetailMatch : null;
  if (!create && !list && !capability && !events && !bytesMatch && !detailMatch && !visibility) return false;
  try {
    const transport = request.transportContext;
    // Check ingress evidence here as well as the mesh matrix. A forwarded request
    // or a non-local principal doesn't gain local authority through a loopback hop.
    if (!transport || (transport.transport !== "loopback" && transport.transport !== "unix-socket")
      || transport.peer || transport.guest || transport.scoped || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || (transport.principal && transport.principal.kind !== "local_process" && transport.principal.kind !== "local_operator")) {
      throw new ShowError("show_forbidden", 403);
    }
    if ((create || visibility) && request.headers.origin !== undefined) throw new ShowError("show_forbidden", 403);
    const store = deps.store;
    if (capability) {
      json(response, 200, {
        "shows.v1": Boolean(store),
        "shows.requestId": Boolean(store),
        "shows.revision": Boolean(store),
        "shows.checkpoint": Boolean(store),
        "shows.visibility": Boolean(store),
        ...SHOW_LIMITS,
      });
      return true;
    }
    if (!store) throw new ShowError("shows_unavailable", 503);
    const webOrigin = resolveShowWebOrigin(deps);
    if (visibility) {
      // Don't silently apply a change when a caller put dryRun in the query.
      if (url.search) throw new ShowError("invalid_show_visibility");
      const type = request.headers["content-type"];
      if (typeof type !== "string" || type.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new ShowError("unsupported_media_type", 415);
      }
      const parsed = visibilitySchema.safeParse(await readRequestBody(request, { maxBytes: 1024, requireJsonContentType: true }));
      if (!parsed.success) throw new ShowError("invalid_show_visibility");
      json(response, 200, await store.setRemoved(visibility[1]!, parsed.data.removed, parsed.data.dryRun));
    } else if (create) {
      const parsed = inputSchema.safeParse(await readRequestBody(request, { maxBytes: SHOW_LIMITS.inlineManifestBytes + 32_768, requireJsonContentType: true }));
      if (!parsed.success) throw new ShowError("invalid_show_request");
      const { path, paths, checkpoint, title, caption, questions, audience, requestId } = parsed.data;
      const caller = attributedCaller(request, parsed.data.caller, deps.personActorIds);
      let session: ReturnType<typeof resolveCallerSession>;
      try { session = resolveCallerSession(deps.snapshot(), caller, "show"); }
      catch (error) { if (error instanceof CallerMismatchError) { json(response, 409, { error: error.message, detail: error.detail }); return true; } throw error; }
      // This proof only links a publication. It cannot grant access, choose
      // the author, or promote a turn to an operator. The ordinary Show checks
      // above apply unchanged. Old clients and expired contexts stay unbound.
      const proof = request.headers["x-openscout-show-proof"];
      let binding: { flightId: string; invocationId: string } | undefined;
      if (transport.transport === "unix-socket" && typeof proof === "string" && deps.verifyTurnCredential) {
        try {
          const claims = deps.verifyTurnCredential(proof);
          if (claims.agentId === caller.actorId) {
            binding = { flightId: claims.flightId, invocationId: claims.invocationId };
          }
        } catch {
          // A stale context is not evidence. Never echo the credential.
        }
      }
      if (checkpoint !== undefined) {
        const validated = validateCheckpoint(checkpoint);
        if (!validated.ok) throw new ShowError("invalid_checkpoint_manifest", 400);
        const assetPaths = paths && paths.length > 0 ? paths : path ? [path] : [];
        const result = await store.showCheckpoint({
          checkpoint: validated.checkpoint,
          paths: assetPaths,
          currentDirectory: caller.currentDirectory,
          agentId: caller.actorId,
          ...binding,
          sessionId: session.sessionId,
          harness: session.harness,
          title,
          caption,
          questions,
          audience,
          requestId,
        });
        json(response, result.replayed ? 200 : 201, {
          show: result.show,
          ...(result.shows.length > 1 ? { shows: result.shows } : {}),
          url: buildShowUrl(result.show.id, webOrigin),
          ...(result.replayed ? { replayed: true } : {}),
        });
      } else {
        const targetPaths = paths && paths.length > 0 ? paths : [path!];
        if (targetPaths.length > 1) {
          const result = await store.showPacket({
            paths: targetPaths,
            currentDirectory: caller.currentDirectory,
            agentId: caller.actorId,
            ...binding,
            sessionId: session.sessionId,
            harness: session.harness,
            title,
            caption,
            questions,
            audience,
            requestId,
          });
          json(response, result.replayed ? 200 : 201, {
            show: result.show,
            shows: result.shows,
            url: buildShowUrl(result.show.id, webOrigin),
            ...(result.replayed ? { replayed: true } : {}),
          });
        } else {
          const { show, replayed } = await store.showRequest({
            path: targetPaths[0]!,
            currentDirectory: caller.currentDirectory,
            agentId: caller.actorId,
            ...binding,
            sessionId: session.sessionId,
            harness: session.harness,
            title,
            caption,
            questions,
            audience,
            requestId,
          });
          json(response, replayed ? 200 : 201, {
            show,
            url: buildShowUrl(show.id, webOrigin),
            ...(replayed ? { replayed: true } : {}),
          });
        }
      }
    } else if (list || events) {
      const project = url.searchParams.get("projectRoot");
      const since = Number(url.searchParams.get("since") ?? 0);
      if (!Number.isSafeInteger(since) || since < 0) throw new ShowError("invalid_show_since");
      if (list) {
        const filter = url.searchParams.getAll("removed");
        if (filter.length > 1 || (filter.length && filter[0] !== "1" && filter[0] !== "0")) throw new ShowError("invalid_show_visibility");
        const removed = filter[0] === "1";
        const shows = project ? await store.list(project, since, removed) : await store.listAll(since, removed);
        json(response, 200, { shows, removed });
      } else {
        const projectRoot = project ? await realpath(project) : null;
        if (streams >= 32) throw new ShowError("show_stream_limit", 503);
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
        streams++;
        const visibilityChanges = url.searchParams.get("visibility") === "1";
        let closed = false;
        let sequence = 0;
        const write = (frame: string) => {
          if (!closed && response.write(frame) === false) { close(); response.end(); }
        };
        const unsubscribe = store.subscribe(show => {
          if ((projectRoot === null || show.projectRoot === projectRoot) && show.createdAt > since) {
            sequence++;
            write(`event: show.created\nid: ${show.id}\ndata: ${JSON.stringify(show)}\n\n`);
          }
        });
        const stopVisibility = visibilityChanges ? store.subscribeVisibility((show, removed) => {
          if ((projectRoot !== null && show.projectRoot !== projectRoot) || show.createdAt <= since) return;
          sequence++;
          const { id, projectRoot: project, worktree, agentId, sessionId, sourcePath } = show;
          const change = { id, projectRoot: project, worktree, agentId, sessionId, sourcePath, removed };
          write(`event: show.visibility\ndata: ${JSON.stringify(change)}\n\n`);
        }) : undefined;
        // A per-subscription count lets a listener detect missing events.
        // Ordinary streams keep their existing comment-only heartbeat.
        const confirm = () => write(visibilityChanges
          ? `event: show.coverage\ndata: ${sequence}\n\n`
          : ": keepalive\n\n");
        const timer = setInterval(confirm, 15_000);
        const close = () => {
          if (closed) return;
          closed = true;
          streams--;
          clearInterval(timer);
          unsubscribe();
          stopVisibility?.();
        };
        response.on("close", close); response.on("error", close);
        write(": connected; list after connecting to reconcile missed events\n\n");
        if (visibilityChanges) confirm();
      }
    } else if (detailMatch) {
      const detail = await store.detail(detailMatch[1]!);
      json(response, 200, { ...detail, url: buildShowUrl(detail.show.id, webOrigin) });
    } else if (bytesMatch) {
      const record = await store.get(bytesMatch[1]!);
      const header = request.headers.range;
      let range: [number, number] | undefined;
      try { range = showByteRange(Array.isArray(header) ? header.join(",") : header, record.byteSize); }
      catch (error) { response.writeHead(416, { "content-range": `bytes */${record.byteSize}` }); response.end(); return true; }
      // Open before yielding: an eviction cannot change an in-flight version's bytes.
      const file = await open(store.blobPath(record.id), "r").catch(() => { throw new ShowError("show_not_found", 404); });
      try {
        const start = range?.[0] ?? 0, end = range?.[1] ?? record.byteSize - 1;
        const safeInline = /^(?:image\/(?:png|jpeg|gif|webp)|video\/(?:mp4|webm|quicktime))$/.test(record.mediaType);
        response.writeHead(range ? 206 : 200, {
          "content-type": safeInline ? record.mediaType : "application/octet-stream",
          "content-disposition": safeInline ? "inline" : "attachment",
          "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'",
          "cache-control": "no-store", "accept-ranges": "bytes", "content-length": Math.max(0, end - start + 1),
          etag: `"${record.sha256}"`, ...(range ? { "content-range": `bytes ${start}-${end}/${record.byteSize}` } : {}),
        });
        // Drain-aware bounded reads, including slow/aborted video clients.
        let closed = false; response.on("close", () => { closed = true; });
        for (let offset = start; offset <= end && !closed;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, end - offset + 1));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
          if (!bytesRead || closed) break;
          offset += bytesRead;
          if (response.write(buffer.subarray(0, bytesRead)) === false && !closed) await new Promise<void>(resolve => {
            const done = () => { response.off?.("drain", done); response.off?.("close", done); resolve(); };
            response.on("drain", done); response.on("close", done);
          });
        }
        response.end();
      } finally { await file.close(); }
    }
  } catch (error) {
    if (response.getHeader?.("content-type")) { response.destroy?.(); return true; }
    if (senderUnverified(response, error)) return true;
    if (error instanceof ShowError) json(response, error.status, { error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
    else if (visibility && error instanceof BrokerHttpRequestError) json(response, error.status, { error: error.code });
    else if (visibility && error instanceof SyntaxError) json(response, 400, { error: "invalid_show_visibility" });
    else if (visibility) json(response, 503, { error: "show_visibility_unavailable" });
    else json(response, 400, { error: "show_failed_check_path_and_permissions" });
  }
  return true;
}
