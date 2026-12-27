// A background job owns its own terminal. Borrow a client for one turn, never
// resume the transcript or type into a terminal inherited from the launcher.
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  claudeTranscriptPathForSession, readBoundedClaudeFile, resolveClaudeConfigDirectory, type ClaudeSessionRecord,
} from "../claude-session-records.js";
import { stripDimTerminalRuns, tmuxPaneTailBlockingHarnessDialog } from "../local-agents.js";
import { execSystemFile } from "../system-probes/exec.js";
import { resolveClaudeExecutable, resolveExecutableFromSearch } from "../tool-resolution.js";
import type { BeforeKeystroke, InPlaceActivity, InPlaceDelivery } from "./deliver.js";
import { askClaudeChannel, claudeChannelState } from "./claude-channel-socket.js";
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

// After a client detaches Claude can leave the job summary at "working"
// long after the live process is idle. Require a completed last turn as well.
async function lastTurnFinished(path: string, sessionId: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, 65536));
    await file.read(bytes, 0, bytes.length, size - bytes.length);
    const last = JSON.parse(bytes.toString("utf8").trimEnd().split("\n").at(-1)!);
    return last.sessionId === sessionId && last.type === "system" && last.subtype === "turn_duration";
  } finally {
    await file.close();
  }
}

export async function listBackgroundAgents(claude: string, env = process.env): Promise<unknown[]> {
  const { stdout } = await execSystemFile(claude, ["agents", "--json"], { timeoutMs: 3000, env });
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("No Claude agent list");
  return rows;
}

// An operator may already have an attach client in another terminal. Exclude
// our own pane by PID, and refuse an ambiguous name rather than taking focus.
async function anotherClient(jobId: string, ownPid?: number) {
  const { stdout } = await execSystemFile("ps", ["-axww", "-o", "pid=,args="], { timeoutMs: 2000, maxStdoutBytes: 8 * 1024 * 1024 });
  return stdout.split("\n").some(line => {
    const match = /^\s*(\d+)\s+(?:\S*\/)?claude\s+attach\s+(.+?)\s*$/u.exec(line);
    return match && Number(match[1]) !== ownPid && (match[2] === jobId || !/^[a-f0-9]{8}$/u.test(match[2]!));
  });
}

export async function findClaudeBackground(record: ClaudeSessionRecord, env = process.env,
  initialList?: () => Promise<unknown[]>): Promise<BackgroundJob | null> {
  const { sessionId, jobId, pid, cwd } = record;
  if (record.kind !== "bg" || !jobId || !cwd || record.paneUnverified || record.tmux) return null;
  const transcript = await backgroundTranscript(record, env).catch(() => null);
  const claude = resolveClaudeExecutable(env)?.path;
  const tmux = resolveExecutableFromSearch({ names: ["tmux"], env })?.path;
  if (!claude || !tmux || !transcript) return null;

  // Both identifiers must be unique. Never infer a job from a prefix or title.
  const inspect = async (initial = false): Promise<InPlaceActivity | null> => {
    const rows = initial && initialList ? await initialList() : await listBackgroundAgents(claude, env);
    const matches = rows.filter((row): row is Record<string, unknown> =>
      !!row && typeof row === "object" && (("id" in row && row.id === jobId) || ("sessionId" in row && row.sessionId === sessionId)));
    const [job] = matches;
    if (matches.length !== 1 || !job || job.kind !== "background" || job.id !== jobId || job.sessionId !== sessionId
      || job.pid !== pid || job.cwd !== cwd) return null;
    if (job.state === "blocked" || job.status === "waiting") return "blocked";
    if (job.status === "busy") return "busy";
    if (job.state === "working") {
      return job.status === "idle" && record.status === "idle" && await lastTurnFinished(transcript, sessionId).catch(() => false)
        ? "idle" : "busy";
    }
    return job.state === "done" && (job.status === "idle" || job.status === "shell") ? "idle" : "unknown";
  };
  const activity = await inspect(true).catch(() => null);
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
      if (body.length > 4096 || body.split("\n").length > 16) {
        return fail("This message exceeds the background terminal limit of 4096 characters or 16 lines. Shorten it or use the Scout channel.");
      }
      if (!body.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(body) || /^[!/#@&]/u.test(body.trimStart())) {
        return fail("The message cannot be safely pasted into Claude.");
      }
      attaching.add(sessionId);
      let dir: string | undefined;
      // Private server, no user tmux config, no shell interpolation. The body
      // travels only on stdin. Closing this PTY drops the client, not the job.
      const run = async (args: string[], input?: string) => (await execSystemFile(tmux,
        ["-S", join(dir!, "s"), "-f", "/dev/null", ...args], { env, input, timeoutMs: 2500 })).stdout;
      try {
        if (await anotherClient(jobId)) return fail("Another Claude client may already be attached. Nothing was typed.");
        dir = await mkdtemp(join(tmpdir(), "sc-"));
        await run(["new-session", "-d", "-x", "240", "-y", "64", "--", claude, "attach", jobId]);
        const client = Number(await run(["display-message", "-p", "#{pane_pid}"]));
        const unchanged = async () => {
          if (!Number.isInteger(client) || client <= 1 || await inspect() !== "idle" || await anotherClient(jobId, client)) return false;
          const ping = await askClaudeChannel({ op: "ping", sessionId }, { env });
          return claudeChannelState(ping, sessionId, pid) === "absent";
        };
        const composer = async () => {
          const capture = await run(["display-message", "-p", "#{cursor_flag} #{cursor_x} #{cursor_y}", ";", "capture-pane", "-ep"]);
          return readComposer(capture);
        };
        let draft: string | null | undefined;
        await until(async () => {
          draft = await composer();
          return draft !== undefined;
        }, 3500);
        if (typeof draft === "string") return fail("The background job has an unsent draft. Review it in Claude before retrying.");
        if (draft !== null || !await unchanged()) {
          return fail("Cannot verify an idle background job with an empty prompt.");
        }
        // Newer tmux escapes ESC as literal ^[ by default. Only Scout adds
        // escape sequences here, after rejecting controls in the message.
        // Older servers preserve ESC already and do not accept paste-buffer -S.
        const commands = await run(["list-commands"]);
        const rawPaste = /^paste-buffer .*?\[-[a-zA-Z]*S[a-zA-Z]*\]/m.test(commands);
        await before?.(place);
        if (!await unchanged() || await composer() !== null) return fail("The Claude job or prompt changed before paste.");
        // Short pastes avoid Claude collapsing a long message into a chip that
        // cannot be compared with the intended text. Never clear an unknown draft.
        const paste = body.replace(/[^\n]{1,320}|\n/gu, part => "\x1b[200~" + part + "\x1b[201~");
        await run(["load-buffer", "-"], paste);
        started = true;
        await run(["paste-buffer", rawPaste ? "-rdS" : "-rd"]);
        const matches = async () => sameDraft(await composer(), body);
        if (!await until(matches, 2000) || !await unchanged() || !await matches()) {
          return fail("Return was not pressed. An unverified draft may remain. Inspect it in Claude before retrying.");
        }
        // Only undo text that we can still attribute to this paste. A failed
        // Enter has an unknown outcome: never edit the prompt after attempting it.
        let tail: ReturnType<typeof openLineTail>;
        try {
          tail = openLineTail(transcript, (await stat(transcript)).size);
        } catch {
          const cleared = await recoverDraft(body, composer, unchanged, () => run(["send-keys", "C-u"])).catch(() => false);
          return fail(cleared ? "Transcript unavailable. Scout removed its unsent draft."
            : "Transcript unavailable. Return was not pressed. Inspect the draft in Claude before retrying.");
        }
        await run(["send-keys", "Enter"]);
        if (!await confirmTurn(tail, sessionId, body)) {
          return fail("Return was pressed but the original conversation did not confirm the message. Check it before retrying.");
        }
        return { ok: true, ...place };
      } catch {
        return fail(started ? "Delivery is uncertain. Check the conversation and draft before retrying."
          : "Could not verify the temporary Claude attachment. Nothing was pasted.");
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
        if (text === body) accepted = true;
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
  if (!/^─{10}/u.test(plain[y + 1] ?? "")) return undefined;
  // Only the surrounding rules delimit the input. A continuation can start
  // with a model name or a prompt glyph and still belong to the message.
  let start = y;
  while (start > 0 && !/^─{10}/u.test(plain[start - 1] ?? "")) start--;
  if (start === 0 || !/^❯\s/u.test(plain[start] ?? "")) return undefined;
  const first = stripVTControlCharacters(stripDimTerminalRuns(lines[start]!)).slice(2);
  if (start === y && !first) return x === 2 ? null : undefined;
  const rest = plain.slice(start + 1, y + 1);
  if (rest.some(line => line && !line.startsWith("  "))) return undefined;
  return [first, ...rest.map(line => line.slice(2))].join("\n");
}

function sameDraft(draft: string | null | undefined, body: string) {
  return typeof draft === "string" && normalizeBlindPromptWords(draft) === normalizeBlindPromptWords(body);
}

// Ctrl-U erases one visual line, or the separator at the start of a line.
// Stop on any change we cannot explain. Never send Escape, Ctrl-C or Return.
async function recoverDraft(body: string, read: () => Promise<string | null | undefined>,
  unchanged: () => Promise<boolean>, erase: () => Promise<string>) {
  let expected = body;
  for (let step = 0; step < 32; step++) {
    if (!await unchanged()) return false;
    const draft = await read();
    if (draft === null) return true;
    if (draft !== expected) return false;
    const last = expected.lastIndexOf("\n");
    expected = expected.endsWith("\n") ? expected.slice(0, -1) : expected.slice(0, last + 1);
    await erase();
    if (!await until(async () => (await read()) === (expected || null), 400)) return false;
    if (!expected) return true;
  }
  return false;
}
