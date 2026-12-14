import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { POST_LIMITS, type AgentEndpoint, type ScoutPost, type ScoutShow } from "@openscout/protocol";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, readRequestBody, senderUnverified } from "./broker-http-helpers.js";
import { brokerAttributionFor } from "./broker-attribution.js";
import { endpointStronglyMatchesSession } from "./broker-endpoint-selection.js";
import { BrokerShowStore, ShowError } from "./broker-show-store.js";
import { BrokerPostStore, PostError, postFromShow, preparePost } from "./broker-post-store.js";

export const callerSchema = z.object({
  actorId: z.string().min(1).max(256),
  currentDirectory: z.string().min(1).max(4096),
  metadata: z.object({ sessionId: z.string().max(512).optional(), harness: z.string().max(64).optional() }).optional(),
}).strict();
export type PostCaller = z.infer<typeof callerSchema>;

/**
 * The caller with its actor attributed by the broker: a proven operator, a
 * turn credential's agent, or an unproven named agent. An unproven person claim
 * throws SenderUnverifiedError, which the routes answer with 403.
 */
export function attributedCaller(request: RuntimeHttpRequestLike, caller: PostCaller, personActorIds?: () => ReadonlySet<string>): PostCaller {
  const attribution = brokerAttributionFor({ claimedActorId: caller.actorId, context: request.transportContext, personActorIds: personActorIds?.() });
  return attribution.actorId === caller.actorId ? caller : { ...caller, actorId: attribution.actorId };
}

export class CallerMismatchError extends Error {
  constructor(message: string, readonly detail: string) { super(message); }
}

/**
 * The session behind a caller. A harness passes its own native id
 * (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID); endpoints keep that id under
 * several keys, so match every key that proves the session. An id no endpoint
 * holds yet is kept as the caller gave it. Only an id that belongs to another
 * agent, or a harness that contradicts the matched endpoint, is refused.
 */
export function resolveCallerSession(snapshot: Pick<RuntimeSnapshot, "endpoints">, caller: PostCaller, prefix: "show" | "post"): { sessionId?: string; harness?: string; endpoint?: AgentEndpoint } {
  const sessionId = caller.metadata?.sessionId?.trim() || undefined;
  const harness = caller.metadata?.harness?.trim() || undefined;
  const all = Object.values(snapshot.endpoints);
  const own = all.filter(e => e.agentId === caller.actorId);
  let endpoint: AgentEndpoint | undefined;
  if (sessionId) {
    endpoint = own.find(e => endpointStronglyMatchesSession(e, sessionId));
    if (!endpoint) {
      const other = all.find(e => e.agentId !== caller.actorId && endpointStronglyMatchesSession(e, sessionId, harness as AgentEndpoint["harness"] | undefined));
      if (other) throw new CallerMismatchError(`${prefix}_session_mismatch_check_caller`, `session ${sessionId} belongs to ${other.agentId}, not ${caller.actorId}; check OPENSCOUT_AGENT`);
    }
  } else if (own.length === 1) endpoint = own[0];
  if (endpoint && harness && endpoint.harness !== harness) {
    throw new CallerMismatchError(`${prefix}_harness_mismatch_check_caller`, `${caller.actorId} runs in ${endpoint.harness}, but the caller says ${harness}`);
  }
  return { sessionId: sessionId ?? endpoint?.sessionId, harness: endpoint?.harness ?? harness, ...(endpoint ? { endpoint } : {}) };
}

const linkSchema = z.object({ url: z.string().min(1).max(POST_LIMITS.linkCharacters), title: z.string().max(POST_LIMITS.linkTitleCharacters).optional() }).strict();
const inputSchema = z.object({
  text: z.string().min(1).max(POST_LIMITS.textCharacters),
  file: z.string().min(1).max(4096).optional(),
  links: z.array(linkSchema).max(POST_LIMITS.links).optional(),
  milestone: z.boolean().optional(),
  caller: callerSchema,
}).strict();

export type PostAuthorNamer = (input: { agentId: string; harness?: string; sessionId?: string; endpoint?: AgentEndpoint }) => string | undefined;

export type PostHttpDeps = {
  store?: BrokerPostStore;
  shows?: BrokerShowStore;
  snapshot: () => Pick<RuntimeSnapshot, "agents" | "endpoints">;
  authorName?: PostAuthorNamer;
  /** Optional per-request factory so batch reads build session/display resolvers once. */
  createAuthorName?: () => PostAuthorNamer;
  /** Ids of person actors, so an unproven claim of one is refused. */
  personActorIds?: () => ReadonlySet<string>;
};

type PostOrShowEntry =
  | { kind: "post"; post: ScoutPost; createdAt: number; id: string }
  | { kind: "show"; show: ScoutShow; createdAt: number; id: string };

/** Posts and the shows no post carries, oldest first, newest `limit`. */
export async function listPosts(deps: PostHttpDeps, since: number, limit: number): Promise<ScoutPost[]> {
  if (limit <= 0) return [];
  // A carried show may predate `since`, so fold against every post.
  const all = await deps.store!.list(0);
  const carried = new Set<string>();
  const combined: PostOrShowEntry[] = [];
  for (const post of all) {
    if (post.file) carried.add(post.file.showId);
    if (post.createdAt > since) {
      combined.push({ kind: "post", post, createdAt: post.createdAt, id: post.id });
    }
  }
  if (deps.shows) {
    for (const show of await deps.shows.listAll(since)) {
      if (!carried.has(show.id)) {
        combined.push({ kind: "show", show, createdAt: show.createdAt, id: show.id });
      }
    }
  }
  combined.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const selected = combined.slice(-limit);
  const showAgentIds = new Set<string>();
  for (const entry of selected) {
    if (entry.kind === "show") showAgentIds.add(entry.show.agentId);
  }
  if (showAgentIds.size === 0) {
    return selected.map(entry => (entry as Extract<PostOrShowEntry, { kind: "post" }>).post);
  }
  const authorName = deps.createAuthorName ? deps.createAuthorName() : deps.authorName;
  let endpointsByAgentId: Map<string, AgentEndpoint[]> | undefined;
  if (authorName) {
    const snapshot = deps.snapshot();
    endpointsByAgentId = new Map<string, AgentEndpoint[]>();
    for (const id in snapshot.endpoints) {
      if (!Object.hasOwn(snapshot.endpoints, id)) continue;
      const endpoint = snapshot.endpoints[id]!;
      if (!showAgentIds.has(endpoint.agentId)) continue;
      const list = endpointsByAgentId.get(endpoint.agentId);
      if (list) list.push(endpoint);
      else endpointsByAgentId.set(endpoint.agentId, [endpoint]);
    }
  }
  return selected.map(entry => {
    if (entry.kind === "post") return entry.post;
    const show = entry.show;
    const name = authorName?.({
      agentId: show.agentId,
      harness: show.harness,
      sessionId: show.sessionId,
      endpoint: endpointsByAgentId?.get(show.agentId)?.find(
        e => !show.sessionId || endpointStronglyMatchesSession(e, show.sessionId),
      ),
    });
    return postFromShow(show, name);
  });
}

export async function handlePostRoute(request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike, url: URL, deps: PostHttpDeps): Promise<boolean> {
  const method = request.method ?? "GET";
  const create = method === "POST" && url.pathname === "/v1/posts";
  const list = method === "GET" && url.pathname === "/v1/posts";
  if (!create && !list) return false;
  try {
    const transport = request.transportContext;
    if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped) throw new PostError("post_forbidden", 403);
    // A browser-origin write could otherwise attach a local file the page names.
    if (create && request.headers.origin) throw new PostError("post_forbidden", 403);
    const store = deps.store;
    if (!store) throw new PostError("posts_unavailable", 503);
    if (create) {
      const parsed = inputSchema.safeParse(await readRequestBody(request, { maxBytes: 32_768, requireJsonContentType: true }));
      if (!parsed.success) throw new PostError("invalid_post_request");
      const { file, milestone } = parsed.data;
      const caller = attributedCaller(request, parsed.data.caller, deps.personActorIds);
      const session = resolveCallerSession(deps.snapshot(), caller, "post");
      // Refuse a bad post before its file becomes a show.
      const { text, links } = preparePost(parsed.data);
      const shows = deps.shows;
      if (file && !shows) throw new PostError("post_files_unavailable", 503);
      const attachment = file && shows ? {
        // The show store resolves the path the same way and refuses what it cannot read.
        key: await realpath(resolve(caller.currentDirectory, file)).catch(() => resolve(caller.currentDirectory, file)),
        keyOf: (showId: string) => shows.get(showId).then(show => show.sourcePath, () => undefined),
        attach: () => shows.show({ path: file, caption: text, currentDirectory: caller.currentDirectory, agentId: caller.actorId, sessionId: session.sessionId, harness: session.harness }),
      } : undefined;
      const authorName = deps.createAuthorName ? deps.createAuthorName() : deps.authorName;
      const name = authorName?.({ agentId: caller.actorId, harness: session.harness, sessionId: session.sessionId, endpoint: session.endpoint });
      const post = await store.post({ text, links, milestone, currentDirectory: caller.currentDirectory, file: attachment, author: { agentId: caller.actorId, sessionId: session.sessionId, harness: session.harness, name } });
      json(response, 201, { post });
    } else {
      const since = Number(url.searchParams.get("since") ?? 0);
      if (!Number.isSafeInteger(since) || since < 0) throw new PostError("invalid_post_since");
      const limit = Number(url.searchParams.get("limit") ?? POST_LIMITS.listDefault);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > POST_LIMITS.listLimit) throw new PostError("invalid_post_limit");
      json(response, 200, { posts: await listPosts(deps, since, limit) });
    }
  } catch (error) {
    if (senderUnverified(response, error)) return true;
    if (error instanceof CallerMismatchError) { json(response, 409, { error: error.message, detail: error.detail }); return true; }
    const known = error instanceof PostError || error instanceof ShowError;
    const detail = known ? (error as PostError).detail : undefined;
    json(response, known ? (error as PostError).status : 400, { error: known ? (error as Error).message : "post_failed", ...(detail ? { detail } : {}) });
  }
  return true;
}
