import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { TailEvent } from "./types.js";

const maxBytes = 160_000;
const run = promisify(execFile);
const source = /\.(?:[cm]?[tj]sx?|swift|py|rs|go|java|kt|scala|rb|php|c|cpp|cc|h|hpp|m|mm|css|scss|html|vue|svelte|sh|sql|mdx?|json|toml|ya?ml|dart|zig|ex|exs|lua|cs|xml|proto|graphql|txt)$/i;
type Touch = { path: string; state: string; lastTouchedAt: number };
type RecordValue = Record<string, unknown>;
const obj = (v: unknown): RecordValue => v && typeof v === "object" ? v as RecordValue : {};
const str = (v: unknown) => typeof v === "string" ? v : "";
const line = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : undefined;

// Never interpret command text, a model's prose, or a viewer-supplied path as file access.
export class SessionFiles {
  readonly files = new Map<string, Touch>();
  constructor(readonly root: string, readonly harness: string, readonly session: string) {
    if (!isAbsolute(root) || resolve(root) === "/" || resolve(root) === homedir()) throw Error("No project directory");
  }

  // Claude offsets restart on resume. Prefer a stable transcript UUID
  // for replay and live deduplication without changing other tail consumers.
  identify(event: TailEvent): TailEvent {
    if (event.source !== "claude") return event;
    const uuid = str(obj(event.raw).uuid);
    return /^[a-f0-9-]{36}$/i.test(uuid) ? { ...event, id: event.sessionId + ":" + uuid } : event;
  }

  observe(touch: Touch, cwd = this.root) {
    const name = str(touch.path).replace(/^"(.*)"$/, "$1").replace(/^~\//, homedir() + "/");
    if (!name || name.length > 1024 || name.split("/").includes("..") || !isAbsolute(cwd)) return;
    const path = relative(this.root, resolve(cwd, name));
    if (!source.test(path) || path.split("/").some(p => !/^[\p{L}\p{N}_@()[\]+ -][\p{L}\p{N}_@()[\]+ .-]*$/u.test(p)
      || /^(?:node_modules|vendor|credentials?|secrets?|tokens?|passwords?|private[-_]?key)(?:[.-]|$)/i.test(p))) return;
    const prior = this.files.get(path);
    if (!prior || prior.lastTouchedAt <= touch.lastTouchedAt) {
      this.files.delete(path);
      this.files.set(path, { path, lastTouchedAt: touch.lastTouchedAt,
        state: prior?.state === "modified" || touch.state === "modified" ? "modified" : "read" });
      if (this.files.size > 256) {
        const oldest = this.files.keys().next();
        if (!oldest.done) this.files.delete(oldest.value);
      }
    }
    return path;
  }

  // A completed Codex fileChange is a tool-result in Scout tail. One invocation
  // can change several files. Give each path a separate identity and preview.
  projectBatch(e: TailEvent) {
    const event = this.project(e);
    if (!event) return [];
    if (this.harness !== "codex" || !("tool" in event)) return [event];
    const payload = obj(obj(e.raw).payload), item = obj(payload.item);
    const changes: Array<{ path: string; preview: string }> = [];
    if (e.kind === "tool-result" && /^file_?change$/i.test(str(item.type ?? item.kind))) {
      const records = Array.isArray(item.changes) ? item.changes : Array.isArray(item.paths) ? item.paths : [item];
      for (const value of records.slice(0, 32)) {
        const record = obj(value);
        changes.push({ path: str(record.path ?? record.filePath ?? value), preview: str(record.diff) });
      }
    } else if (payload.type === "patch_apply_end" && payload.success !== false) {
      for (const [path, change] of Object.entries(obj(payload.changes)).slice(0, 32))
        changes.push({ path, preview: str(obj(change).unified_diff) });
    } else if (event.tool === "apply_patch") {
      const patch = str(payload.input ?? obj(obj(e.raw).input).patch).slice(0, 32000);
      for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
        changes.push({ path: m[1], preview: patch.slice(m.index + m[0].length, m.index + m[0].length + 4096).split("\n*** ")[0].trim() });
        if (changes.length === 32) break;
      }
    }
    const projected = changes.flatMap(({ path: name, preview }, index) => {
      const path = this.observe({ path: name, lastTouchedAt: e.ts, state: "modified" }, e.cwd || this.root);
      if (!path) return [];
      return [{ ...event, id: event.id + ":file:" + index, tool: "Edit", path, write: true, delta: undefined,
        call: index ? "" : event.call, preview: preview.slice(0, 4096) }];
    });
    return projected.length ? projected : [event];
  }

  project(e: TailEvent) {
    if (!e.id || e.sessionId !== this.session || e.source !== this.harness ||
        !["assistant", "user", "tool", "tool-result"].includes(e.kind)) return;
    const raw = obj(e.raw), payload = obj(raw.payload), item = obj(payload.item);
    const event = { type: "event", id: e.id, kind: e.kind, at: e.ts, summary: str(e.summary).slice(0, 1200) };
    if (e.kind === "assistant" || e.kind === "user") {
      if (/reasoning|thinking/i.test(str(payload.type) + str(item.type) + str(raw.type))) return;
      // Only surface public text. Never forward raw transcripts, internal blocks or tool output.
      const visible = obj(raw.message).content;
      if (e.kind === "assistant" && Array.isArray(visible)) {
        const text = visible.filter(b => b?.type === "text").map(b => str(b.text)).join("\n");
        if (!text) return;
        event.summary = text.slice(0, 6000);
      } else if (e.kind === "assistant" && this.harness === "antigravity" && typeof raw.content === "string") {
        event.summary = raw.content.slice(0, 6000);
      }
      return event;
    }
    const blocks = obj(raw.message).content;
    const block = Array.isArray(blocks) ? obj(blocks[Number(raw.apiBlockIndex)] ??
      blocks.find(b => b?.type === "tool_use" || b?.type === "tool_result")) : {};
    let input = obj(block.input ?? raw.input ?? payload.arguments);
    if (typeof payload.arguments === "string" && payload.arguments.length < 64000) {
      try { input = obj(JSON.parse(payload.arguments)); } catch { /* Incomplete tool arguments */ }
    }
    const call = str(raw.tool_use_id ?? block.tool_use_id ?? block.id ?? payload.call_id ?? item.id);
    const tool = str(raw.tool ?? raw.tool_name ?? block.name ?? payload.name ?? item.type);
    const diff = obj(raw.diff);
    const target = str(raw.path ?? input.file_path ?? input.path ?? input.filePath ?? item.filePath ?? item.path);
    let preview = str(diff.preview);
    if (tool === "Edit" && !preview) {
      const part = (value: unknown, sign: string) => str(value).slice(0, 1950).split("\n").map(l => sign + l).join("\n");
      if (input.old_string || input.new_string) preview = part(input.old_string, "-") + "\n" + part(input.new_string, "+");
    }
    const write = /^(?:Edit|Write|MultiEdit|apply_patch|write_file|replace_file_content|FileChange)$/i.test(tool);
    const path = e.kind === "tool" && target ? this.observe({ path: target, lastTouchedAt: e.ts,
      state: write ? "modified" : "read" }, e.cwd || this.root) : undefined;
    // Keep the harness totals separate from the bounded excerpt. Never forward raw diff metadata.
    const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
    const delta = path && write && count(diff.add) && count(diff.del) ? { add: diff.add, del: diff.del } : undefined;
    return { ...event, tool, call, path, write, model: str(e.model).slice(0, 100) || undefined, delta,
      line: line(raw.startLine ?? input.offset ?? input.startLine),
      end: line(raw.endLine ?? input.endLine), preview: path ? preview.slice(0, 4096) : undefined };
  }

  async *watch(path: string, signal: AbortSignal, interval = 500) {
    if (!this.files.has(path)) throw Error("File was not observed in this session");
    const root = await realpath(this.root);
    if (root === "/" || root === homedir() || (await lstat(resolve(this.root))).isSymbolicLink()) {
      throw Error("No project directory");
    }
    const file = resolve(root, path);
    let version = "", first = true, missing = false;
    while (!signal.aborted) {
      try {
        const result = await readVersion(file, version);
        if (result && !signal.aborted) {
          const base = first ? await gitBase(file, signal) : undefined;
          if (signal.aborted) return;
          version = result.version;
          first = missing = false;
          yield { type: "snapshot" as const, path, text: result.text, saved: result.saved, base };
        }
      } catch (err) {
        if (signal.aborted) return;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        if (!missing) yield { type: "missing" as const, path };
        version = "";
        missing = true;
      }
      if (!signal.aborted) await sleep(interval, undefined, { signal }).catch(() => {});
    }
  }
}

function decode(bytes: Buffer) {
  if (bytes.length > maxBytes || bytes.includes(0)) throw Error("Unsupported file");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
async function readVersion(file: string, last: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > maxBytes) throw Error("Unsupported file");
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  if (last === version) return;
  if (await realpath(file) !== file) throw Error("Linked path");
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = async () => {
      const s = await fd.stat({ bigint: true });
      return s.isFile() && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") === version;
    };
    if (!await same() || await realpath(file) !== file) return;
    const buf = Buffer.alloc(Number(stat.size) + 1);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    if (bytesRead === Number(stat.size) && await same()) {
      return { version, text: decode(buf.subarray(0, bytesRead)), saved: Number(stat.mtimeNs / 1000000n) };
    }
  } finally { await fd.close(); }
}

// One literal path on first selection only. No diff drivers, git status or repository scan.
async function gitBase(file: string, signal: AbortSignal) {
  const name = basename(file);
  const git = async (...args: string[]) => (await run("git", ["--no-optional-locks", "--literal-pathspecs", ...args], {
    cwd: dirname(file), signal, timeout: 1300, maxBuffer: maxBytes + 1, encoding: "buffer",
    env: { PATH: process.env.PATH, HOME: homedir(), GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  })).stdout;
  try {
    const entry = (await git("ls-tree", "-lz", "HEAD", "--", name)).toString();
    if (!entry) {
      if ((await git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", name)).length)
        return { kind: "new" as const, text: "" };
      return;
    }
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\s+(\d+)\t/.exec(entry);
    if (match && Number(match[2]) <= maxBytes)
      return { kind: "head" as const, text: decode(await git("cat-file", "blob", match[1])) };
  } catch { /* No git history or too large. Keep the saved source available. */ }
}
