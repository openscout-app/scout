import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isA2ATerminalTaskState } from "@openscout/protocol";
import { resolveOpenScoutStateDirectory } from "@openscout/runtime";
import type { ScoutCommandContext } from "../../../cli/context.ts";
import { parseRemoteA2AUrl, resumeRemoteTask, type OutboundA2AAskResult } from "./outbound.ts";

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

// Project only identifiers, not task bodies, credentials, output, or RPC metadata.
export function saveRemoteTask(env: NodeJS.ProcessEnv, result: OutboundA2AAskResult, senderId: string, token?: string) {
  const { taskId, contextId, state } = result;
  if (!taskId) return;
  const targetUrl = parseRemoteA2AUrl(result.targetUrl).toString();
  const fields = [taskId, contextId, senderId, state, decodeURIComponent(targetUrl)].join("\n");
  const secrets = [token, env.OPENSCOUT_A2A_TOKEN, env.OPENSCOUT_A2A_INVITE_TOKEN];
  if (!/^[\w.:~-]{1,512}$/.test(taskId) || fields.length > 8192 ||
      /(?:osa2a_|ai_)[\w-]{16,}/.test(fields) || secrets.some(s => s && fields.includes(s))) {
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
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 100) throw error;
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
  const ref = result.taskId?.replace(/^(?=-|a2a:)/, "a2a:");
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

export async function tryRemoteTask(ctx: ScoutCommandContext, ref: string, timeoutSeconds?: number) {
  const id = ref.replace(/^a2a:/, "");
  const matches = read(ctx.env).filter(row => row.taskId === id);
  if (!matches.length) {
    if (ref.startsWith("a2a:")) throw new Error("No matching remote A2A receipt in this instance. Check the task ID and instance.");
    return false;
  }
  if (matches.length > 1) throw new Error("Ambiguous remote task ID across A2A targets; refusing to poll.");
  const row = matches[0]!;
  const result = await resumeRemoteTask(row.targetUrl, id, { env: ctx.env, senderId: row.senderId, timeoutSeconds });
  saveRemoteTask(ctx.env, result, row.senderId);
  ctx.output.writeValue(remoteReceipt(result), renderRemoteReceipt);
  return true;
}
