// Operator input for a thread already loaded by the local Codex daemon.
// A short-lived client reads and addresses the thread by id. It leaves the
// original client's subscription, turn settings and approval requests alone.
import { join } from "node:path";
import { connectCodexAppServerSocket, defaultCodexAppServerControlSocketPath } from "./codex-app-server-connection.js";

export type LoadedCodexThread =
  | { state: "idle" }
  | { state: "active"; turnId: string }
  | { state: "blocked"; reason: "approval" | "input" | "unavailable" };

type Request = <T>(method: string, params: unknown) => Promise<T>;
export type LoadedCodexSendStatus = "accepted" | "changed" | "refused" | "unconfirmed";
export type LoadedCodexSendOutcome = "steered" | "started";
export interface LoadedCodexSendDetail {
  status: LoadedCodexSendStatus;
  outcome?: LoadedCodexSendOutcome;
  turnId?: string;
  detail?: string;
}
export type LoadedCodexInterruptStatus = "accepted" | "not_active" | "changed" | "refused" | "unconfirmed";
export interface LoadedCodexInterruptDetail {
  status: LoadedCodexInterruptStatus;
  turnId?: string;
  detail?: string;
}

function localSocket(): string {
  return process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "app-server-control", "app-server-control.sock") : defaultCodexAppServerControlSocketPath();
}

class RpcRefusal extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

const TURN_ENDED_REFUSAL_RE = /no active turn|expected.*turn|turn.*not.*active|turn.*not.*in.*progress|turn.*completed|turn.*ended|turn.*mismatch|no turn in progress/iu;

function isProvenTurnEndedRefusal(error: unknown): error is RpcRefusal {
  return error instanceof RpcRefusal && TURN_ENDED_REFUSAL_RE.test(error.message);
}

async function withDaemon<T>(socketPath: string, use: (request: Request, userAgent?: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  // Calls on this connection run sequentially. Ignore notifications and
  // requests for the client that owns the session, even if their ids collide.
  let sequence = 0;
  let pending: { id: string; resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
  const connection = await connectCodexAppServerSocket({ socketPath, signal, connectTimeoutMs: 1200, handlers: {
    onMessage(text) {
      let message;
      try { message = JSON.parse(text); } catch { return; }
      if (!pending || !message || message.method || message.id !== pending.id) return;
      if (message.error) {
        const errMessage = typeof message.error?.message === "string" && message.error.message.trim()
          ? message.error.message.trim()
          : "Codex refused the request.";
        const errCode = typeof message.error?.code === "number" ? message.error.code : undefined;
        pending.reject(new RpcRefusal(errMessage, errCode));
      } else if ("result" in message) pending.resolve(message.result);
    },
    onClose() { pending?.reject(new Error("Codex disconnected.")); },
  } });
  const request: Request = async <R>(method: string, params: unknown) => {
    signal?.throwIfAborted();
    const id = String(++sequence);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<R>((resolve, reject) => {
        pending = { id, resolve: value => resolve(value as R), reject };
        timer = setTimeout(() => reject(new Error("Codex did not respond.")), method === "thread/sample" ? 10_000 : 3000);
        connection.send(JSON.stringify({ id, method, params }));
      });
    } finally { clearTimeout(timer); pending = undefined; }
  };
  const abort = () => pending?.reject(new Error("Codex request cancelled."));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const hello = await request<{ userAgent?: string }>("initialize", { clientInfo: { name: "scout", version: "1" }, capabilities: { experimentalApi: true } });
    connection.send(JSON.stringify({ method: "initialized" }));
    return await use(request, hello?.userAgent);
  } finally {
    signal?.removeEventListener("abort", abort);
    await connection.close();
  }
}

export type LoadedCodexSample =
  | { status: "unavailable" | "skipped" }
  | { status: "sampled"; text: string | null; inputTokens?: number; cachedInputTokens?: number };

/** One ephemeral response from the exact finished turn. Never resume, steer or
 * start a thread. Only definite lack of support permits a separate completion. */
export async function sampleLoadedCodexThread(
  input: { threadId: string; expectedTurnId: string; model: string; prompt: string; signal?: AbortSignal },
  socketPath = localSocket(),
): Promise<LoadedCodexSample> {
  const { threadId, expectedTurnId, model, prompt, signal } = input;
  if (signal?.aborted || !threadId.trim() || !expectedTurnId.trim() || !prompt.trim() || !model.trim()) {
    return { status: "skipped" };
  }
  let submitted = false;
  try {
    return await withDaemon<LoadedCodexSample>(socketPath, async (request, userAgent) => {
      // Older servers can silently ignore the model override and bill the parent model.
      const version = userAgent?.match(/\/(\d+)\.(\d+)\.\d+(-)?/u);
      if (!version || (Number(version[1]) === 0 && Number(version[2]) < (version[3] ? 174 : 173))) {
        return { status: "unavailable" };
      }
      const { thread } = await request<{ thread: ThreadRead["thread"] & { modelProvider?: string } }>("thread/read", { threadId });
      if (thread.id !== threadId || thread.modelProvider !== "openai") return { status: "skipped" };
      if (thread.status.type === "notLoaded") return { status: "unavailable" };
      if (thread.status.type !== "idle") return { status: "skipped" };
      submitted = true;
      const result = await request<{
        sourceTurnId: string; text?: string | null; inputTokens?: number; cachedInputTokens?: number;
      }>("thread/sample", {
        threadId, expectedTurnId, prompt, model, effort: "low", disableMcp: true, interruptOnCancel: true,
      });
      if (result.sourceTurnId !== expectedTurnId || signal?.aborted) return { status: "skipped" };
      return {
        status: "sampled", text: typeof result.text === "string" ? result.text : null,
        inputTokens: result.inputTokens, cachedInputTokens: result.cachedInputTokens,
      };
    }, signal);
  } catch (error) {
    if (signal?.aborted) return { status: "skipped" };
    if (!submitted || (error instanceof RpcRefusal && error.code === -32601)) return { status: "unavailable" };
    return { status: "skipped" };
  }
}

type Turn = { id: string; status: string };
type ThreadRead = { thread: { id: string; historyMode?: string; status: { type: string; activeFlags?: string[] }; turns?: Turn[] } };

async function readThread(request: Request, threadId: string): Promise<LoadedCodexThread | null> {
  const { thread } = await request<ThreadRead>("thread/read", { threadId });
  if (thread.id !== threadId || thread.status.type === "notLoaded") return null;
  if (thread.status.type === "idle") return { state: "idle" };
  if (thread.status.type === "active") {
    const flags = thread.status.activeFlags;
    if (flags?.includes("waitingOnApproval")) return { state: "blocked", reason: "approval" };
    if (flags?.includes("waitingOnUserInput")) return { state: "blocked", reason: "input" };
    if (flags?.length === 0) {
      let turn: Turn | undefined;
      if (thread.historyMode === "legacy") {
        // Legacy rollouts expose turns on thread/read instead of the paging API.
        const detail = await request<ThreadRead>("thread/read", { threadId, includeTurns: true }).catch(() => null);
        if (detail?.thread.id === threadId && detail.thread.status.type === "active" && detail.thread.status.activeFlags?.length === 0) {
          turn = detail.thread.turns?.at(-1);
        }
      } else {
        const page = await request<{ data: Turn[] }>("thread/turns/list", {
          threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
        }).catch(() => null);
        turn = page?.data?.[0];
      }
      if (turn?.status === "inProgress" && turn.id) return { state: "active", turnId: turn.id };
    }
  }
  return { state: "blocked", reason: "unavailable" };
}

export async function inspectLoadedCodexThread(threadId: string, socketPath = localSocket()): Promise<LoadedCodexThread | null> {
  try { return await withDaemon(socketPath, request => readThread(request, threadId)); }
  catch { return null; }
}

export async function sendToLoadedCodexThreadDetailed(
  threadId: string,
  expected: Exclude<LoadedCodexThread, { state: "blocked" }>,
  text: string,
  socketPath = localSocket(),
): Promise<LoadedCodexSendDetail> {
  let submitting = false;
  try {
    return await withDaemon(socketPath, async request => {
      const current = await readThread(request, threadId);
      if (current?.state !== expected.state) return { status: "changed" };
      if (current.state === "active" && expected.state === "active" && current.turnId !== expected.turnId) return { status: "changed" };
      const input = [{ type: "text", text, text_elements: [] }];
      submitting = true;
      if (expected.state === "active") {
        try {
          const result = await request<{ turnId: string }>("turn/steer", { threadId, expectedTurnId: expected.turnId, input });
          return result?.turnId === expected.turnId
            ? { status: "accepted", outcome: "steered" }
            : { status: "unconfirmed" };
        } catch (error) {
          // Promote turn/steer -> turn/start ONLY after a proven no-write turn-end
          // JSON-RPC refusal AND a fresh read confirming the exact thread is now idle.
          if (isProvenTurnEndedRefusal(error)) {
            const after = await readThread(request, threadId).catch(() => null);
            if (after?.state === "idle") {
              const started = await request<{ turn?: { id?: string } }>("turn/start", { threadId, input });
              return started?.turn?.id
                ? { status: "accepted", outcome: "started" }
                : { status: "unconfirmed" };
            }
          }
          throw error;
        }
      }
      const result = await request<{ turn?: { id?: string } }>("turn/start", { threadId, input });
      return result?.turn?.id
        ? { status: "accepted", outcome: "started" }
        : { status: "unconfirmed" };
    });
  } catch (error) {
    if (!submitting) return { status: "changed" };
    return { status: error instanceof RpcRefusal ? "refused" : "unconfirmed" };
  }
}

export async function sendToLoadedCodexThread(
  threadId: string,
  expected: Exclude<LoadedCodexThread, { state: "blocked" }>,
  text: string,
  socketPath = localSocket(),
): Promise<LoadedCodexSendStatus> {
  const detail = await sendToLoadedCodexThreadDetailed(threadId, expected, text, socketPath);
  return detail.status;
}

/**
 * Strictly steer an active turn on a thread loaded in the local Codex managed
 * daemon. Never promotes to `turn/start` if the turn ended between inspection
 * and actuation — callers receive `{ status: "changed" }` instead.
 */
export async function steerLoadedCodexThread(
  threadId: string,
  expectedTurnId: string,
  text: string,
  socketPath = localSocket(),
): Promise<LoadedCodexSendDetail> {
  let submitting = false;
  try {
    return await withDaemon(socketPath, async request => {
      const current = await readThread(request, threadId);
      if (!current || current.state !== "active" || current.turnId !== expectedTurnId) {
        return {
          status: current?.state === "blocked" ? "refused" : "changed",
          ...(current?.state === "blocked" ? { detail: `session_blocked:${current.reason}` } : {}),
        };
      }
      const input = [{ type: "text", text, text_elements: [] }];
      submitting = true;
      try {
        const result = await request<{ turnId?: string }>("turn/steer", {
          threadId,
          expectedTurnId,
          input,
        });
        return result?.turnId === expectedTurnId
          ? { status: "accepted", outcome: "steered", turnId: expectedTurnId }
          : { status: "unconfirmed", turnId: expectedTurnId };
      } catch (error) {
        if (isProvenTurnEndedRefusal(error)) {
          return { status: "changed", detail: error.message };
        }
        throw error;
      }
    });
  } catch (error) {
    if (!submitting) return { status: "changed", detail: error instanceof Error ? error.message : String(error) };
    return {
      status: error instanceof RpcRefusal ? "refused" : "unconfirmed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Request interruption of the active turn on a thread loaded in the local
 * Codex managed daemon. Never returns `"accepted"` for idle, unloaded, or
 * blocked threads.
 */
export async function interruptLoadedCodexThread(
  threadId: string,
  expectedTurnId?: string,
  socketPath = localSocket(),
): Promise<LoadedCodexInterruptDetail> {
  let submitting = false;
  let activeTurnId: string | undefined;
  try {
    return await withDaemon(socketPath, async request => {
      const current = await readThread(request, threadId);
      if (!current || current.state === "idle") {
        return { status: "not_active" };
      }
      if (current.state === "blocked") {
        return { status: "refused", detail: `session_blocked:${current.reason}` };
      }
      if (expectedTurnId && current.turnId !== expectedTurnId) {
        return { status: "changed", turnId: current.turnId };
      }
      activeTurnId = current.turnId;
      submitting = true;
      try {
        await request<unknown>("turn/interrupt", { threadId, turnId: current.turnId });
        return { status: "accepted", turnId: current.turnId };
      } catch (error) {
        if (isProvenTurnEndedRefusal(error)) {
          return { status: "changed", turnId: current.turnId, detail: error.message };
        }
        throw error;
      }
    });
  } catch (error) {
    if (!submitting) {
      return { status: "changed", detail: error instanceof Error ? error.message : String(error) };
    }
    return {
      status: error instanceof RpcRefusal ? "refused" : "unconfirmed",
      ...(activeTurnId ? { turnId: activeTurnId } : {}),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
