#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const usage = "scout file-stream NODE/HARNESS/SESSION [--control] [--conversation ID] [--json]";
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  conversation: { type: "string", multiple: true }, control: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" },
}});
if (values.help) { console.log(usage); process.exit(0); }
const ref = positionals[0] ?? "";
const conversations = values.conversation ?? [];
const atom = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,160}$/;
if (conversations.length > 2 || !conversations.every(v => atom.test(v)) || positionals.length !== 1
  || ref.split("/").length !== 3 || !ref.split("/").every(v => atom.test(v))) {
  console.error(usage);
  process.exit(2);
}

const endpoint = new URL("/v1/tail/files", process.env.OPENSCOUT_BROKER_URL ?? "http://127.0.0.1:43110");
if (!["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)) throw Error("File streams require the local Scout broker");
const watch = crypto.randomUUID();
const lifetime = new AbortController();
const { signal } = lifetime;
function stop() {
  lifetime.abort();
  process.stdin.pause();
}
for (const sig of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.once(sig, stop);
process.stdout.once("error", stop);
function send(line: string) {
  if (signal.aborted) return;
  if (process.stdout.writableLength > 2_000_000) { stop(); return; }
  process.stdout.write(line + "\n");
}
function post(path?: string) {
  return fetch(endpoint, {
    method: "POST", signal: path === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    redirect: "error", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref, watch, conversations, path }),
  });
}

// Coalesce rapid camera changes without racing requests on the owning node.
let pending: string | undefined, sending = false;
async function select(path: string) {
  pending = path;
  if (sending) return;
  sending = true;
  try {
    while (pending !== undefined && !signal.aborted) {
      const next = pending;
      pending = undefined;
      const response = await post(next);
      await response.body?.cancel();
      if (response.status === 404) send('{"type":"refused"}');
      else if (!response.ok) throw Error("Selection failed");
    }
  } catch { if (!signal.aborted) { process.exitCode = 1; stop(); } }
  finally { sending = false; }
}

async function run() {
  const result = await post();
  if (!result.ok || !result.body || !result.headers.get("content-type")?.startsWith("application/x-ndjson")) {
    console.error("Scout file stream unavailable (" + result.status + "). Check both broker versions, peer access and the exact session ref with scout peek.");
    process.exitCode = 1;
    return;
  }
  if (values.control) {
    const input = createInterface({ input: process.stdin });
    input.on("close", stop);
    input.on("line", text => {
      try {
        const command = text.length < 4096 && JSON.parse(text);
        if (typeof command.path === "string") { void select(command.path); return; }
      } catch { /* Invalid viewer command. */ }
      send('{"type":"refused"}');
    });
  }
  let newest = -1, current = "", timer: ReturnType<typeof setTimeout> | undefined;
  function follow(path: string, at: number) {
    if (!path || at < newest) return;
    newest = at;
    if (path === current) return;
    current = path;
    clearTimeout(timer);
    timer = setTimeout(() => void select(path), 150);
  }
  let buffer = "";
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split("\n");
      buffer = lines.pop() ?? "";
      if (buffer.length > 2500000) throw Error("Oversized frame");
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        send(line);
        if (values.control) continue;
        if (event.type === "session") for (const f of event.files) follow(f.path, f.lastTouchedAt);
        if (event.type === "event" && event.path) follow(event.path, event.at);
      }
    }
    if (!signal.aborted) throw Error("Stream ended");
  } finally { clearTimeout(timer); }
}

try { await run(); }
catch {
  if (!signal.aborted) { console.error("Scout file stream disconnected. Check the local broker and peer connection."); process.exitCode = 1; }
} finally { stop(); }
