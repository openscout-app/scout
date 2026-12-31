import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { flightPermissionRefusals, type FlightPermissionRefusal, type FlightRecord } from "@openscout/protocol";

import { redactPromptText } from "./permission-sign-in.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

/**
 * Tool calls refused in a session that has no dialog of its own: one Scout
 * dispatched, or any other headless run. Nobody watches such a session, so a
 * refusal is told to three parties: the agent that asked (in the denial text),
 * whoever sent the work (on the flight), and the operator.
 */
export type PermissionRefusal = {
  harness: string;
  sessionId: string;
  cwd: string;
  tool: string;
  /** What the call names: a command, a file, a search. */
  command: string | null;
  refusedBy: FlightPermissionRefusal["refusedBy"];
  /** What the agent is told. Names no rule. */
  reason: string;
  /** What the operator is told, when it says more: the rule that matched. */
  detail?: string;
  requestId?: string;
  at: number;
};

/** The denial text for an agent with no dialog: what happened, and what to do about it. */
export function permissionRefusalMessage(tool: string, reason: string): string {
  return `${reason} ${tool} did not run. Do not work around this. Carry on with what you can do without it, `
    + "and name this refused call and its reason in your hand-back.";
}

/** One line for the operator. */
export function permissionRefusalNotice(refusal: PermissionRefusal, agentName: string): string {
  const what = refusal.command ? `${refusal.tool} (${refusal.command.replace(/\s+/gu, " ").trim().slice(0, 200)})` : refusal.tool;
  const detail = refusal.detail && refusal.detail !== refusal.reason ? ` [${refusal.detail}]` : "";
  return redactPromptText(`${agentName} was refused ${what}. ${refusal.reason}${detail}`);
}

const sameRefusal = (a: FlightPermissionRefusal, b: FlightPermissionRefusal) =>
  a.tool === b.tool && a.refusedBy === b.refusedBy && a.reason === b.reason;

/** Repeats of one refusal are counted on one entry, so an agent that retries cannot grow the record. */
export function withFlightRefusal(flight: FlightRecord, refusal: PermissionRefusal): FlightPermissionRefusal[] {
  const next: FlightPermissionRefusal = { tool: refusal.tool, reason: refusal.reason, refusedBy: refusal.refusedBy, at: refusal.at, count: 1 };
  const kept = flightPermissionRefusals(flight);
  const index = kept.findIndex((entry) => sameRefusal(entry, next));
  if (index < 0) return [...kept, next];
  return kept.map((entry, at) => at === index ? { ...entry, at: Math.max(entry.at, next.at), count: entry.count + 1 } : entry);
}

/** A status update built from an older copy of the flight must not erase a refusal recorded meanwhile. */
export function keepFlightRefusals(previous: FlightRecord | undefined, next: FlightRecord): FlightRecord {
  const before = flightPermissionRefusals(previous);
  if (!before.length || next.metadata?.permissionRefusals === previous?.metadata?.permissionRefusals) return next;
  const merged = flightPermissionRefusals(next);
  for (const entry of before) {
    const index = merged.findIndex((other) => sameRefusal(entry, other));
    if (index < 0) merged.push(entry);
    else if (entry.count > merged[index]!.count) merged[index] = entry;
  }
  return { ...next, metadata: { ...next.metadata, permissionRefusals: merged } };
}

/**
 * Where a hook leaves a refusal it made because the runtime could not be
 * reached. The runtime is the only writer of Scout records, so the hook leaves
 * a note here and the runtime records it when it is back.
 */
export function permissionRefusalSpoolPath(): string {
  return join(resolveOpenScoutSupportPaths().runtimeDirectory, "hooks", "permission-refusals");
}

export async function spoolPermissionRefusal(refusal: PermissionRefusal, directory = permissionRefusalSpoolPath()): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `${refusal.at}.${randomUUID()}`;
  const part = join(directory, `${name}.part`);
  const kept = { ...refusal, command: refusal.command === null ? null : redactPromptText(refusal.command) };
  await writeFile(part, JSON.stringify(kept), { mode: 0o600 });
  await rename(part, join(directory, `${name}.json`));
}

function parseRefusal(text: string): PermissionRefusal | null {
  let value: Record<string, unknown>;
  try { value = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const word = (key: string) => typeof value[key] === "string" && value[key] ? value[key] as string : null;
  const harness = word("harness"), sessionId = word("sessionId"), cwd = word("cwd"), tool = word("tool"), reason = word("reason");
  if (!harness || !sessionId || !cwd || !tool || !reason || typeof value.at !== "number") return null;
  // The hook only leaves notes about its own refusals; an operator or rule decision is never read from here.
  return { harness, sessionId, cwd, tool, reason, at: value.at, refusedBy: "scout", command: word("command") };
}

/** Hands each spooled refusal to `record`, oldest first. A note stays until it is recorded. */
export async function drainPermissionRefusals(
  record: (refusal: PermissionRefusal) => Promise<void>,
  directory = permissionRefusalSpoolPath(),
): Promise<number> {
  let names: string[];
  try { names = await readdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let drained = 0;
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const path = join(directory, name);
    const refusal = parseRefusal(await readFile(path, "utf8"));
    if (refusal) {
      await record(refusal);
      drained++;
    }
    await rm(path, { force: true });
  }
  return drained;
}
