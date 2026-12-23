import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isA2ATerminalTaskState } from "@openscout/protocol";
import { resolveOpenScoutStateDirectory } from "@openscout/runtime";
import { parseRemoteA2AUrl, resumeRemoteTask, type OutboundA2AAskResult } from "./outbound.ts";

export type RemoteTaskOutputContext = {
  env: NodeJS.ProcessEnv;
  output: {
    writeValue<T>(value: T, formatText?: (value: T) => string): void;
  };
};

type Receipt = Pick<OutboundA2AAskResult, "targetUrl" | "contextId" | "state"> & {
  taskId: string;
  senderId: string;
  createdAt: string;
  updatedAt: string;
};

function ledger(env: NodeJS.ProcessEnv) {
  return join(resolveOpenScoutStateDirectory(env), "a2a-remote-tasks.json");
}

function read(env: NodeJS.ProcessEnv): Receipt[] {
  try {
    return JSON.parse(readFileSync(ledger(env), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const STALE_PENDING_LOCK_MS = 10_000;

// Project only identifiers, not task bodies, credentials, output, or RPC metadata.
export function saveRemoteTask(
  env: NodeJS.ProcessEnv,
  result: OutboundA2AAskResult,
  senderId: string,
  secretTokens?: string | readonly (string | undefined)[],
) {
  const { taskId, contextId, state } = result;
  if (!taskId) return;
  const targetUrl = parseRemoteA2AUrl(result.targetUrl).toString();
  const fields = [taskId, contextId, senderId, state, decodeURIComponent(targetUrl)].join("\n");
  const extraSecrets = Array.isArray(secretTokens) ? secretTokens : [secretTokens];
  const secrets = [
    ...extraSecrets,
    env.OPENSCOUT_A2A_TOKEN,
    env.OPENSCOUT_A2A_INVITE_TOKEN,
    env.CF_ACCESS_CLIENT_SECRET,
    env.OPENSCOUT_A2A_CF_ACCESS_CLIENT_SECRET,
  ]
    .map(value => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
  if (
    !/^[\w.:~-]{1,512}$/.test(taskId)
    || fields.length > 8192
    || /(?:osa2a_|ai_|osbr_)[\w-]{16,}/.test(fields)
    || /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(fields)
    || secrets.some(secret => fields.includes(secret))
  ) {
    throw new Error("Unsafe remote receipt identifiers; not saved. Do not resubmit.");
  }
  mkdirSync(resolveOpenScoutStateDirectory(env), { recursive: true, mode: 0o700 });
  const path = ledger(env);
  // Exclusive staging file serializes parallel CLI writers; readers only see complete snapshots.
  const staging = path + ".pending";
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(staging, "", { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(staging).mtimeMs > STALE_PENDING_LOCK_MS) {
          rmSync(staging, { force: true });
          if (attempt < 100) continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT" && attempt < 100) continue;
      }
      if (attempt >= 100) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const rows = read(env);
    const prior = rows.find(row => row.taskId === taskId && row.targetUrl === targetUrl);
    const now = new Date().toISOString();
    const row: Receipt = { taskId, targetUrl, senderId, state, contextId: contextId ?? prior?.contextId ?? null,
      createdAt: prior?.createdAt ?? now, updatedAt: now };
    writeFileSync(staging, JSON.stringify([row, ...rows.filter(item => item !== prior)].slice(0, 256)));
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

export function remoteReceipt(result: OutboundA2AAskResult) {
  const { task, ...summary } = result;
  const ref = result.taskId ? `a2a:${result.taskId}` : null;
  return {
    ...summary, transport: "a2a" as const,
    nextAction: ref && !isA2ATerminalTaskState(result.state)
      ? `scout ${result.timedOut || !result.ok || result.state.endsWith("_REQUIRED") ? "status" : "wait"} ${ref}` : null,
  };
}

export function renderRemoteReceipt(value: ReturnType<typeof remoteReceipt>) {
  return [
    `A2A task ${value.taskId ?? "(synchronous)"} -> ${value.targetUrl} · state=${value.state}${value.timedOut ? " (wait timed out)" : ""}`,
    value.outputText, value.error !== value.outputText ? value.error : null,
    value.nextAction && `Next: ${value.nextAction}`,
  ].filter(Boolean).join("\n");
}

export async function tryRemoteTask(ctx: RemoteTaskOutputContext, ref: string, timeoutSeconds?: number) {
  const explicit = ref.startsWith("a2a:");
  const id = explicit ? ref.slice(4) : ref;
  const matches = read(ctx.env).filter(row => row.taskId === id);
  if (!matches.length) {
    if (explicit) throw new Error("No matching remote A2A receipt in this instance. Check the task ID and instance.");
    return false;
  }
  if (matches.length > 1) throw new Error("Ambiguous remote task ID across A2A targets; refusing to poll.");
  const row = matches[0]!;
  let effectiveToken: string | undefined;
  const result = await resumeRemoteTask(row.targetUrl, id, {
    env: ctx.env,
    senderId: row.senderId,
    timeoutSeconds,
    onEffectiveToken: token => { effectiveToken = token; },
  });
  saveRemoteTask(ctx.env, result, row.senderId, [effectiveToken]);
  ctx.output.writeValue(remoteReceipt(result), renderRemoteReceipt);
  if (!result.ok && !result.timedOut) process.exitCode = 1;
  return true;
}
