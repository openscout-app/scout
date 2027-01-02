import { appendSharedLog, logText, resolveSharedLogPath } from "./shared-log.js";

export const SLOW_LOG_ENV = "OPENSCOUT_SLOW_LOG_PATH";
export const SLOW_LOG_FILENAME = "slow-events.jsonl";
export const SLOW_LOG_MAX_BYTES = 20 * 1024 * 1024;
const SLOW_REQUEST_MS = 500;

export type SlowEventKind = "stall" | "request" | "query" | "load" | "build" | (string & {});

/** One thing that took too long, in whichever Scout process saw it. */
export type SlowEvent = {
  /** When it ended, epoch ms. */
  ts: number;
  iso: string;
  source: string;
  kind: SlowEventKind;
  name: string;
  ms: number;
  pid: number;
  detail?: string;
};

export type RecordSlowEventInput = Pick<SlowEvent, "source" | "kind" | "name" | "ms" | "detail"> & {
  ts?: number;
  pid?: number;
  logPath?: string;
  maxBytes?: number;
  env?: Record<string, string | undefined>;
};

export function resolveSlowLogPath(env: Record<string, string | undefined> = process.env): string | null {
  return resolveSharedLogPath(SLOW_LOG_FILENAME, env[SLOW_LOG_ENV], env);
}

/**
 * Appends one slow event to the log every Scout process shares. Callers pass
 * route names, code locations and durations: never SQL, bodies or tokens.
 */
export function recordSlowEvent(input: RecordSlowEventInput): SlowEvent | null {
  const ts = Math.trunc(input.ts ?? Date.now());
  const logPath = input.logPath ?? resolveSlowLogPath(input.env);
  if (!logPath) return null;
  const detail = logText(input.detail);
  const event: SlowEvent = {
    ts,
    iso: new Date(ts).toISOString(),
    source: input.source,
    kind: input.kind,
    name: logText(input.name, 200),
    ms: Math.round(input.ms),
    pid: input.pid ?? process.pid,
    ...(detail ? { detail } : {}),
  };
  return appendSharedLog(logPath, event, input.maxBytes ?? SLOW_LOG_MAX_BYTES) ? event : null;
}

/** `GET /v1/agents/:id`: no query, and nothing in the path that could be an id or a token. */
export function slowRequestName(method: string | undefined, url: string | undefined): string {
  const path = (url ?? "/").split(/[?#]/)[0]!
    .replace(/(\/invites?\/)[^/]+/g, "$1:id")
    .split("/")
    .map((part) => (part.length >= 24 || (part.length >= 8 && /\d/.test(part)) ? ":id" : part))
    .join("/");
  return `${(method ?? "GET").toUpperCase()} ${path}`;
}

const expectedWaits = new WeakMap<object, number>();

/** A route that waits on purpose says for how long, so only the time beyond that counts. */
export function expectResponseWait(response: object, ms: number | undefined): void {
  if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) expectedWaits.set(response, ms);
}

type ObservedResponse = {
  statusCode?: number;
  writeHead: (...args: never[]) => unknown;
  once: (event: "close", listener: () => void) => unknown;
};

/**
 * Records a request whose response took too long to start. Measuring to the
 * first header leaves out streams that stay open. A client that gave up first
 * is recorded too.
 */
export function observeSlowRequest(
  request: { method?: string; url?: string },
  response: ObservedResponse,
  options: {
    source: string;
    thresholdMs?: number;
    now?: () => number;
    record?: (input: RecordSlowEventInput) => unknown;
  },
): void {
  const configured = options.thresholdMs ?? Number(process.env.OPENSCOUT_SLOW_REQUEST_MS ?? SLOW_REQUEST_MS);
  const threshold = Number.isFinite(configured) && configured >= 0 ? configured : SLOW_REQUEST_MS;
  if (threshold === 0) return;
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const { method, url } = request;
  let finished = false;
  const finish = (outcome: string) => {
    if (finished) return;
    finished = true;
    const ms = now() - startedAt;
    if (ms < threshold + (expectedWaits.get(response) ?? 0)) return;
    (options.record ?? recordSlowEvent)({ source: options.source, kind: "request", name: slowRequestName(method, url), ms, detail: outcome });
  };
  const writeHead = response.writeHead;
  response.writeHead = function (this: unknown, ...args: never[]) {
    finish(`status ${String(args[0])}`);
    return Reflect.apply(writeHead, response, args);
  };
  response.once("close", () => finish("closed before a response"));
}
