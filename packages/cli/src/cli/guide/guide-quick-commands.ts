import { required } from "../errors.ts";
/**
 * The guide's user commands: `guide.commands` in user.json, each a slash
 * command that runs a shell command in the current folder without asking the
 * model. `{ "deploy": "git push" }`, or with a summary for the `/` list:
 * `{ "deploy": { "run": "git push", "summary": "push this branch" } }`.
 * Words after the name reach the command as "$@". A built-in name wins.
 */

import { spawn } from "node:child_process";

import { loadUserConfig, type OpenScoutUserConfig } from "@openscout/runtime/user-config";

import { stripTerminalControls } from "../../lib/ui/terminal/plain.ts";
import type { GuideCommand } from "./guide-commands.ts";
import { line, t, type Line } from "./guide-frame.ts";

type QuickCommands = NonNullable<NonNullable<OpenScoutUserConfig["guide"]>["commands"]>;

const NAME = /^[a-z][\w-]*$/i;
const TIMEOUT_MS = 60_000;
const MAX_LINES = 200;

export function readQuickCommands(): QuickCommands {
  try {
    return loadUserConfig().guide?.commands ?? {};
  } catch {
    return {};
  }
}

export type QuickRun = (run: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
  Promise<{ code: number | null; output: string; timedOut: boolean }>;

/** The user's commands as guide commands, skipping bad entries and names a built-in already has. */
export function quickGuideCommands(config: QuickCommands, builtins: GuideCommand[], run: QuickRun = runShell): GuideCommand[] {
  const taken = new Set(builtins.flatMap(c => [c.id, ...(c.aliases ?? [])]));
  const out: GuideCommand[] = [];
  for (const [rawName, entry] of Object.entries(config)) {
    const name = rawName.toLowerCase();
    const shell = typeof entry === "string" ? entry : entry?.run;
    if (!NAME.test(name) || taken.has(name) || typeof shell !== "string" || !shell.trim()) continue;
    taken.add(name);
    const summary = typeof entry === "object" && entry.summary?.trim() ? entry.summary.trim() : clip(shell.trim(), 40);
    out.push({
      id: name,
      group: "yours",
      summary,
      cli: shell.trim(),
      reading: "running…",
      run: async io => {
        const args = io.args ? io.args.split(/\s+/) : [];
        if (args.length) io.setCli?.(`${shell.trim()} ${io.args}`);
        const result = await run(shell, args, { cwd: io.context.cwd, env: io.context.env as NodeJS.ProcessEnv });
        return quickLines(result);
      },
    });
  }
  return out;
}

export function quickLines(result: { code: number | null; output: string; timedOut: boolean }): Line[] {
  const rows = plainOutput(result.output).split("\n");
  while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
  const out: Line[] = rows.slice(0, MAX_LINES).map(row => [t(row, "smoke")]);
  if (rows.length > MAX_LINES) out.push(line(`… ${rows.length - MAX_LINES} more lines`, "ash"));
  if (result.timedOut) out.push(line(`Stopped after ${TIMEOUT_MS / 1000} s.`, "fault"));
  else if (result.code !== 0) out.push(line(`Exited with ${result.code ?? "a signal"}.`, "fault"));
  else if (!out.length) out.push(line("Done, no output.", "ash"));
  return out;
}

/** Colour and cursor sequences dropped, then any other control character. */
function plainOutput(text: string): string {
  return stripTerminalControls(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\r\n?/g, "\n"));
}

function clip(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

/** `sh -c "<run>" <name> args…`: the user's own command, in its own process group so a timeout stops all of it. */
const runShell: QuickRun = (run, args, { cwd, env }) => new Promise(resolve => {
  const child = spawn("/bin/sh", ["-c", run, "scout-guide", ...args], {
    cwd, env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  let output = "";
  let timedOut = false;
  const take = (chunk: Buffer) => { if (output.length < 256_000) output += chunk.toString("utf8"); };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-required(child.pid, "child.pid"), "SIGTERM"); } catch { child.kill("SIGTERM"); }
  }, TIMEOUT_MS);
  child.on("error", error => { clearTimeout(timer); resolve({ code: 127, output: `${output}${error.message}\n`, timedOut }); });
  child.on("close", code => { clearTimeout(timer); resolve({ code, output, timedOut }); });
});
