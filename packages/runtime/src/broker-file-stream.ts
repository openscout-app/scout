import type { MessageRecord, ObservedSessionBrief } from "@openscout/protocol";
import { redactSecretsDeep } from "@openscout/agent-sessions/secret-redaction";
import { json, readRequestBody } from "./broker-http-helpers.js";
import { createSessionBriefRead } from "./broker-session-brief-read.js";
import { readWorkspaceFootprint } from "./session-workspace.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { pipeWebResponseToNode } from "./spine/http.js";
import { transportPrincipal } from "./transport-principal.js";
import { SessionFiles } from "./tail/file-stream.js";
import { readTailEventsForSession, subscribeTail } from "./tail/service.js";
import type { TailEvent } from "./tail/types.js";

const atom = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,160}$/;
type Command = { ref: string; watch: string; path?: string; conversations?: string[] };
type Deps = {
  nodeId: string;
  control: (keyId: string) => boolean;
  forward: (node: string, body: string, signal: AbortSignal) => Promise<Response>;
  conversations?: ConversationSource;
  readBrief?: ReturnType<typeof createSessionBriefRead>;
  history?: (session: string, harness: string) => Promise<TailEvent[]>;
  subscribe?: typeof subscribeTail;
  grantCheckMs?: number;
};
function parse(input: Command): Command {
  const { ref, watch, path, conversations = [] } = input;
  if (typeof ref !== "string" || ref.split("/").length !== 3 || !ref.split("/").every(s => atom.test(s))
    || typeof watch !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(watch)
    || (path !== undefined && (typeof path !== "string" || path.length > 1024))
    || !Array.isArray(conversations) || conversations.length > 2 || conversations.some(s => typeof s !== "string" || !atom.test(s))) {
    throw Error("Invalid stream command");
  }
  return { ref, watch, path, conversations: [...new Set(conversations)] };
}

type ConversationSource = {
  subscribe(changed: (ids: ReadonlySet<string>) => void): () => void;
  read(id: string, remote: boolean): MessageRecord[] | undefined;
};
type Deliver = (rows: MessageRecord[] | undefined) => void;

/** One bounded post-commit read per conversation and authority. The
 * synchronous read rechecks sharing. Only the listener owns its sent IDs. */
export function conversationFollows(source: ConversationSource) {
  const groups = new Map<string, { listeners: Set<Deliver>; schedule(): void; stop(): void }>();
  return (id: string, peer: string | undefined, signal: AbortSignal, deliver: Deliver) => {
    if (signal.aborted) return;
    const key = JSON.stringify([id, peer]);
    let group = groups.get(key);
    if (!group) {
      const listeners = new Set<Deliver>();
      let pending = false;
      const schedule = () => {
        if (pending) return;
        pending = true;
        queueMicrotask(() => {
          pending = false;
          if (!listeners.size) return;
          let rows: MessageRecord[] | undefined;
          try { rows = source.read(id, peer !== undefined); } catch { /* disconnect this preview */ }
          for (const send of listeners) send(rows);
        });
      };
      const stop = source.subscribe(ids => { if (ids.has(id)) schedule(); });
      group = { listeners, schedule, stop };
      groups.set(key, group);
    }
    const { listeners, stop } = group;
    const release = () => {
      signal.removeEventListener("abort", release);
      if (listeners.delete(receive) && !listeners.size) {
        groups.delete(key);
        stop();
      }
    };
    const receive: Deliver = rows => {
      if (!rows) release();
      deliver(rows);
    };
    listeners.add(receive);
    signal.addEventListener("abort", release, { once: true });
    group.schedule();
  };
}

// One in-memory follow per viewer. No source or transcript is persisted in the mesh.
export function createFileStreamHandler(deps: Deps) {
  const streams = new Map<string, (path: string) => boolean>();
  const follow = deps.conversations && conversationFollows(deps.conversations);
  const readBrief = deps.readBrief ?? createSessionBriefRead({
    nodeId: deps.nodeId,
    // Skip repository status. Only a watched file needs a Git baseline.
    readWorkspaceFootprint: () => readWorkspaceFootprint(null),
  });
  const history = deps.history ?? (async (session, harness) => (await readTailEventsForSession(session, {
    limit: 180, sources: [harness], includeAllSources: true,
  }))?.events ?? []);
  return async (request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike, remote: boolean) => {
    const tc = request.transportContext;
    const peer = tc?.peer;
    const principal = transportPrincipal(tc);
    const fail = (code: number, error: string) => json(response, code, { error });
    if (!tc || tc.guest || tc.scoped || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || (remote ? tc.transport !== "remote" || peer?.tier !== "control" || principal?.kind !== "mesh_peer"
          || principal.keyId !== peer.keyId || principal.tier !== "control" || !deps.control(peer.keyId)
        : tc.transport === "remote" || !!peer || (principal?.kind !== "local_process" && principal?.kind !== "local_operator"))) return fail(403, "file_stream_forbidden");
    let cmd: Command;
    try { cmd = parse(await readRequestBody<Command>(request, { maxBytes: 8192 })); }
    catch { return fail(400, "invalid_file_stream_request"); }
    const [node, harness, session] = cmd.ref.split("/") as [string, string, string];
    const life = new AbortController();
    const { signal } = life;
    const end = () => life.abort();
    response.on("close", end);
    if (response.destroyed || response.writableEnded) return;
    if (remote && node !== deps.nodeId) return fail(403, "file_stream_wrong_node");
    const key = [peer?.keyId ?? "local", cmd.ref, cmd.watch].join(":");
    // Reserve before any asynchronous lookup, including a dial to another host.
    if (cmd.path === undefined) {
      if (streams.has(key)) return fail(409, "duplicate_file_stream");
      if (streams.size >= 12) return fail(429, "too_many_file_streams");
      streams.set(key, () => false);
      signal.addEventListener("abort", () => streams.delete(key), { once: true });
    }
    if (node !== deps.nodeId) {
      let result: Response;
      try { result = await deps.forward(node, JSON.stringify(cmd), signal); }
      catch { if (!signal.aborted) fail(502, "file_stream_peer_unavailable"); end(); return; }
      if (signal.aborted) { await result.body?.cancel().catch(() => {}); return; }
      if (!result.ok || (cmd.path === undefined && !result.headers.get("content-type")?.startsWith("application/x-ndjson"))) {
        await result.body?.cancel().catch(() => {});
        end();
        return fail(result.ok ? 502 : result.status, "file_stream_peer_refused");
      }
      try {
        await pipeWebResponseToNode(new Response(result.body, { status: result.status,
          headers: { "content-type": cmd.path === undefined ? "application/x-ndjson" : "application/json", "cache-control": "no-store" },
        }), response, { abort: end });
      } catch { response.destroy?.(); } finally { end(); }
      return;
    }
    if (cmd.path !== undefined) {
      if (!streams.get(key)?.(cmd.path)) return fail(404, "file_not_observed");
      return json(response, 200, { ok: true });
    }
    const query = new URL("http://local/v1/observed-sessions/brief");
    query.search = new URLSearchParams({ nodeId: node, harness, nativeSessionId: session }).toString();
    const brief = await readBrief(query).catch(() => null);
    if (signal.aborted) return;
    const b = brief?.body as ObservedSessionBrief | undefined;
    if (brief?.status !== 200 || !b?.cwd || b.identity?.nodeId !== node || b.identity.harness !== harness
      || b.identity.nativeSessionId !== session) {
      end(); return fail(brief?.status === 200 ? 404 : brief?.status ?? 503, "file_stream_session_unavailable");
    }
    let files: SessionFiles;
    try { files = new SessionFiles(b.cwd, harness, session); }
    catch { end(); return fail(422, "file_stream_project_unavailable"); }
    for (const t of b.touchedFiles) files.observe({ ...t, lastTouchedAt: t.lastTouchedAt ?? 0 });
    if (peer && !deps.control(peer.keyId)) { end(); return fail(403, "file_stream_forbidden"); }
    const encoder = new TextEncoder();
    let sink!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { sink = controller; },
      cancel: end,
    }, { highWaterMark: 2_000_000, size: chunk => chunk?.byteLength ?? 0 });
    const send = (data: unknown) => {
      if (signal.aborted) return;
      try {
        const frame = encoder.encode(JSON.stringify(redactSecretsDeep(data)) + "\n");
        if (frame.length > (sink.desiredSize ?? 0)) end();
        else sink.enqueue(frame);
      } catch { end(); }
    };
    // Keep following live edits when the viewer lingers on an earlier file.
    // Only new live tool writes enter this small set, never the replay.
    const watches = new Map<string, AbortController>();
    const recent = new Set<string>();
    let pinned = "";
    function reconcile() {
      const wanted = new Set(recent);
      if (pinned) wanted.add(pinned);
      for (const [path, controller] of watches) {
        if (!wanted.has(path) || !files.files.has(path)) { controller.abort(); watches.delete(path); }
      }
      for (const path of wanted) {
        if (signal.aborted || watches.has(path) || !files.files.has(path)) continue;
        const controller = new AbortController();
        watches.set(path, controller);
        void (async () => {
          try {
            for await (const frame of files.watch(path, controller.signal)) {
              if (!controller.signal.aborted) send(frame);
            }
          } catch { if (!controller.signal.aborted) send({ type: "unavailable", path }); }
          finally { if (watches.get(path) === controller) watches.delete(path); }
        })();
      }
    }
    streams.set(key, path => {
      if (path && !files.files.has(path)) return false;
      pinned = path;
      reconcile();
      return true;
    });
    const seen = new Set<string>();
    function project(event: TailEvent, live: boolean) {
      if (signal.aborted || event.sessionId !== session || event.source !== harness) return;
      event = files.identify(event);
      if (seen.has(event.id)) return;
      seen.add(event.id);
      if (seen.size > 512) seen.delete(seen.values().next().value!);
      for (const frame of files.projectBatch(event)) {
        send(frame);
        if (live && "path" in frame && frame.path && frame.write) {
          recent.delete(frame.path);
          recent.add(frame.path);
          if (recent.size > 3) recent.delete(recent.values().next().value!);
        }
      }
      if (live) reconcile();
    }
    const unsubscribe = (deps.subscribe ?? subscribeTail)(event => project(event, true));
    const check = peer && setInterval(() => { if (!deps.control(peer.keyId)) end(); }, deps.grantCheckMs ?? 5000);
    const heartbeat = setInterval(() => send({ type: "heartbeat" }), 10000);
    signal.addEventListener("abort", () => {
      unsubscribe();
      if (check) clearInterval(check);
      clearInterval(heartbeat);
      for (const c of watches.values()) c.abort();
      try { sink.close(); } catch { /* Disconnected viewer. */ }
    }, { once: true });
    const piping = pipeWebResponseToNode(new Response(body, {
      headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
    }), response, { abort: end });
    send({ type: "session", ref: cmd.ref, title: b.title, model: b.model?.slice(0, 100), state: b.activity.state, files: [...files.files.values()] });
    void history(session, harness).then(events => {
      for (const e of events) project(e, false);
    }).catch(() => send({ type: "history_unavailable" }));
    for (const conversationId of cmd.conversations ?? []) {
      const ids = new Set<string>();
      if (!follow) { send({ type: "disconnected", conversationId }); continue; }
      follow(conversationId, peer?.keyId, signal, messages => {
        if (signal.aborted) return;
        if (peer && !deps.control(peer.keyId)) { end(); return; }
        if (!messages) { send({ type: "disconnected", conversationId }); return; }
        for (const m of messages) {
          if (m.conversationId !== conversationId || ids.has(m.id)) continue;
          ids.add(m.id);
          if (ids.size > 32) ids.delete(ids.values().next().value!);
          send({ type: "message", conversationId, id: m.id, actorId: m.actorId, createdAt: m.createdAt, body: m.body.slice(0, 16000) });
        }
      });
    }
    try { await piping; } catch { response.destroy?.(); } finally { end(); }
  };
}
