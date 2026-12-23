// A background job owns its own terminal. Borrow a client for one turn, never
// resume the transcript or type into a terminal inherited from the launcher.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  claudeTranscriptPathForSession, readBoundedClaudeFile, resolveClaudeConfigDirectory, type ClaudeSessionRecord,
} from "../claude-session-records.js";
import { tmuxPaneTailBlockingHarnessDialog, tmuxPaneTailComposerState } from "../local-agents.js";
import { execSystemFile } from "../system-probes/exec.js";
import { resolveClaudeExecutable, resolveExecutableFromSearch } from "../tool-resolution.js";
import type { BeforeKeystroke, InPlaceActivity, InPlaceDelivery } from "./deliver.js";
import { openLineTail } from "./line-tail.js";
import { normalizeBlindPromptWords } from "./session-input-port.js";

const attaching = new Set<string>();

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 85));
  } while (Date.now() < deadline);
  return false;
}

export type BackgroundJob = {
  location: string;
  activity: InPlaceActivity;
  submit: (body: string, before?: BeforeKeystroke) => Promise<InPlaceDelivery>;
};

// The job may have changed directories. Its launch directory, not necessarily
// its current directory, is where Claude files the conversation.
export async function backgroundTranscript(record: ClaudeSessionRecord, env = process.env): Promise<string | null> {
  if (record.kind !== "bg" || !record.jobId || !/^[a-f0-9]{8}$/u.test(record.jobId)) return null;
  const raw = await readBoundedClaudeFile(join(resolveClaudeConfigDirectory(env), "jobs", record.jobId, "state.json"));
  if (!raw) return null;
  const job = JSON.parse(raw);
  if ((job.resumeSessionId ?? job.sessionId) !== record.sessionId) return null;
  for (const cwd of [job.originCwd, job.cwd, record.cwd]) {
    const path = typeof cwd === "string" && claudeTranscriptPathForSession(cwd, record.sessionId, env);
    if (path) return path;
  }
  return null;
}

export async function findClaudeBackground(record: ClaudeSessionRecord, env = process.env): Promise<BackgroundJob | null> {
  const { sessionId, jobId, pid, cwd } = record;
  if (record.kind !== "bg" || !jobId || !cwd || record.paneUnverified || record.tmux) return null;
  const transcript = await backgroundTranscript(record, env).catch(() => null);
  const claude = resolveClaudeExecutable(env)?.path;
  const tmux = resolveExecutableFromSearch({ names: ["tmux"], env })?.path;
  if (!claude || !tmux || !transcript) return null;

  // Both identifiers must be unique. Never infer a job from a prefix or title.
  const inspect = async (): Promise<InPlaceActivity | null> => {
    const { stdout } = await execSystemFile(claude, ["agents", "--json"], { timeoutMs: 3000, env });
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) return null;
    const matches = rows.filter(row => row?.id === jobId || row?.sessionId === sessionId);
    const [job] = matches;
    if (matches.length !== 1 || job.kind !== "background" || job.id !== jobId || job.sessionId !== sessionId
      || job.pid !== pid || job.cwd !== cwd) return null;
    if (job.state === "blocked" || job.status === "waiting") return "blocked";
    if (job.status === "busy" || job.state === "working") return "busy";
    return job.state === "done" && (job.status === "idle" || job.status === "shell") ? "idle" : "unknown";
  };
  const activity = await inspect().catch(() => null);
  if (!activity) return null;
  const place = { via: "claude-attach" as const, location: `Claude background job ${jobId}` };
  return {
    location: place.location, activity,
    async submit(body, before) {
      if (activity === "blocked") return { ok: false, ...place, code: "session_blocked" };
      if (activity !== "idle" || attaching.has(sessionId)) {
        return { ok: false, ...place, code: "busy", detail: "The background job is not free for input." };
      }
      let started = false;
      const fail = (detail: string): InPlaceDelivery => ({
        ok: false, ...place, code: "in_place_failed", detail, ...(!started ? { nothingSent: true as const } : {}),
      });
      if (!body.trim() || body.length > 4096 || body.split("\n").length > 16 || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(body) || /^[!/]/u.test(body.trimStart())) {
        return fail("The message cannot be safely pasted into Claude.");
      }
      attaching.add(sessionId);
      let dir: string | undefined;
      // Private server, no user tmux config, no shell interpolation. The body
      // travels only on stdin. Closing this PTY drops the client, not the job.
      const run = async (args: string[], input?: string) => (await execSystemFile(tmux,
        ["-S", join(dir!, "s"), "-f", "/dev/null", ...args], { env, input, timeoutMs: 2500 })).stdout;
      try {
        dir = await mkdtemp(join(tmpdir(), "sc-"));
        await run(["new-session", "-d", "-x", "240", "-y", "64", "--", claude, "attach", jobId]);
        const composer = async () => {
          const capture = await run(["display-message", "-p", "#{cursor_flag} #{cursor_x} #{cursor_y}", ";", "capture-pane", "-ep"]);
          return readComposer(capture);
        };
        let draft: string | null | undefined;
        await until(async () => {
          draft = await composer();
          return draft !== undefined;
        }, 3500);
        if (draft !== null || await inspect() !== "idle") {
          return fail("Cannot verify an idle background job with an empty prompt.");
        }
        await before?.(place);
        if (await inspect() !== "idle" || await composer() !== null) return fail("The Claude job or prompt changed before paste.");
        // Short pastes avoid Claude collapsing a long message into a chip that
        // cannot be compared with the intended text. Never clear an unknown draft.
        const paste = body.replace(/[^\n]{1,320}|\n/gu, part => "\x1b[200~" + part + "\x1b[201~");
        await run(["load-buffer", "-"], paste);
        started = true;
        await run(["paste-buffer", "-rd"]);
        const matches = async () => normalizeBlindPromptWords(await composer() ?? "") === normalizeBlindPromptWords(body);
        if (!await until(matches, 2000) || await inspect() !== "idle" || !await matches()) {
          return fail("The background job or draft could not be verified. Return was not pressed.");
        }
        const tail = openLineTail(transcript, (await stat(transcript)).size);
        await run(["send-keys", "Enter"]);
        if (!await confirmTurn(tail, sessionId, body)) {
          return fail("Return was pressed but the original conversation did not confirm the message. Check it before retrying.");
        }
        return { ok: true, ...place };
      } catch {
        return fail("Could not verify delivery through the temporary Claude attachment.");
      } finally {
        if (dir) {
          await run(["kill-server"]).catch(() => undefined);
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
        attaching.delete(sessionId);
      }
    },
  };
}

async function confirmTurn(tail: ReturnType<typeof openLineTail>, sessionId: string, body: string) {
  let accepted = false;
  return until(async () => {
    await tail.read(line => {
      try {
        const row = JSON.parse(line);
        if (row.sessionId !== sessionId || row.type !== "user" || row.isSidechain || row.isMeta) return;
        const content = row.message?.content;
        const text = Array.isArray(content)
          ? content.filter(block => block?.type === "text").map(block => block.text).join("\n") : content;
        if (typeof text === "string" && normalizeBlindPromptWords(text) === normalizeBlindPromptWords(body)) accepted = true;
      } catch { /* skip malformed lines */ }
    });
    return accepted;
  }, 5000);
}

// Only the active, ruled Claude prompt counts. A previous prompt in scrollback,
// an invisible cursor, or a menu with a selection arrow is not a composer.
function readComposer(capture: string): string | null | undefined {
  const [cursor, ...lines] = capture.split("\n");
  const [visible, x, y] = cursor!.trim().split(" ").map(Number);
  if (visible !== 1 || y === undefined || tmuxPaneTailBlockingHarnessDialog(capture)) return undefined;
  const plain = lines.map(stripVTControlCharacters);
  let start = y;
  while (start > 0 && !/^❯\s/u.test(plain[start] ?? "")) start--;
  if (!/^─{10}/u.test(plain[start - 1] ?? "") || !/^─{10}/u.test(plain[y + 1] ?? "")) return undefined;
  const prompt = tmuxPaneTailComposerState(lines.slice(start, y + 1).join("\n"));
  if (prompt === null && (x !== 2 || start !== y)) return undefined;
  return prompt;
}
