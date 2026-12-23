/**
 * The guide's last conversation, kept so `scout --continue` and `/resume` can
 * pick it up: `<OpenScout home>/guide/last.json`. One conversation is kept,
 * the latest, as `claude --continue` keeps one per folder. Questions and
 * answers only; commands are re-run, not replayed.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveOpenScoutHomeForEnv } from "@openscout/runtime/config";
import { assertTestIsolatedUserData } from "@openscout/runtime/support-paths";

export type GuideTurn = { question: string; answer: string };

export type SavedGuideConversation = { savedAt: number; turns: GuideTurn[] };

/** Enough to scroll back through; the prompt carries only the last few. */
const KEEP = 20;

export function guideHistoryPath(env: Record<string, string | undefined> = process.env): string {
  return join(resolveOpenScoutHomeForEnv(env), "guide", "last.json");
}

/** The last conversation, or null when there is none or it can't be read. */
export function readGuideConversation(env: Record<string, string | undefined> = process.env): SavedGuideConversation | null {
  try {
    const value = JSON.parse(readFileSync(guideHistoryPath(env), "utf8")) as Partial<SavedGuideConversation>;
    const turns = Array.isArray(value.turns)
      ? value.turns.filter((t): t is GuideTurn => typeof t?.question === "string" && typeof t?.answer === "string")
      : [];
    return turns.length ? { savedAt: typeof value.savedAt === "number" ? value.savedAt : 0, turns } : null;
  } catch {
    return null;
  }
}

/** Saves the conversation so far. Failing to save never stops the guide. */
export function saveGuideConversation(turns: GuideTurn[], env: Record<string, string | undefined> = process.env, now = Date.now()): void {
  if (!turns.length) return;
  try {
    // Under a test runner, only an isolated OPENSCOUT_HOME is written.
    assertTestIsolatedUserData("save the guide conversation", "OPENSCOUT_HOME");
    const path = guideHistoryPath(env);
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ savedAt: now, turns: turns.slice(-KEEP) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch {
    // The answer is on screen; only remembering it failed.
  }
}

/** "3 questions from 2 hours ago". */
export function describeGuideConversation(saved: SavedGuideConversation, now = Date.now()): string {
  const count = `${saved.turns.length} question${saved.turns.length === 1 ? "" : "s"}`;
  if (!saved.savedAt) return count;
  const minutes = Math.max(0, Math.round((now - saved.savedAt) / 60_000));
  const ago = minutes < 1 ? "just now"
    : minutes < 60 ? `${minutes} minute${minutes === 1 ? "" : "s"} ago`
      : minutes < 60 * 24 ? `${Math.round(minutes / 60)} hour${Math.round(minutes / 60) === 1 ? "" : "s"} ago`
        : `${Math.round(minutes / 1440)} day${Math.round(minutes / 1440) === 1 ? "" : "s"} ago`;
  return `${count} from ${ago}`;
}
