import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import type { ScoutCommandContext } from "../context.ts";

const exec = promisify(execFile);
export type GuideSignIn = {
  harness: string;
  state: "signed-in" | "signed-out" | "unknown";
  detail?: string;
  next?: string;
};

async function status(context: ScoutCommandContext, command: string, args: string[]) {
  try {
    const result = await exec(command, args, {
      cwd: context.cwd, env: context.env, timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    return { ...result, ok: true };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", ok: false };
  }
}

/** Only fixed labels, allowlisted fields, and counts leave these probes. */
export async function readGuideSignIns(context: ScoutCommandContext): Promise<GuideSignIn[]> {
  const [claude, codex, opencode] = await Promise.all([
    status(context, "claude", ["auth", "status"]),
    status(context, "codex", ["login", "status"]),
    status(context, "opencode", ["auth", "list"]),
  ]);
  const c: GuideSignIn = { harness: "claude", state: "unknown" };
  try {
    const value = JSON.parse(claude.stdout);
    if (value?.loggedIn === true && claude.ok) {
      c.state = "signed-in";
      const plan = ({ max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise" } as Record<string, string>);
      const label = typeof value.subscriptionType === "string" && Object.hasOwn(plan, value.subscriptionType)
        ? plan[value.subscriptionType] : "plan not reported";
      c.detail = value.authMethod === "claude.ai" ? `claude.ai · ${label}` : undefined;
    }
    if (value?.loggedIn === false) Object.assign(c, { state: "signed-out", next: "claude auth login" });
  } catch { /* No recognized status. */ }

  const x: GuideSignIn = { harness: "codex", state: "unknown" };
  for (const row of stripVTControlCharacters(`${codex.stdout}\n${codex.stderr}`).split("\n").map(s => s.trim())) {
    if (row === "Logged in using ChatGPT" && codex.ok) Object.assign(x, { state: "signed-in", detail: "ChatGPT · plan not reported" });
    if (/^Logged in using an API key(?:\s|$)/.test(row) && codex.ok) Object.assign(x, { state: "signed-in", detail: "API key" });
    if (row === "Not logged in") Object.assign(x, { state: "signed-out", next: "codex login" });
  }

  const o: GuideSignIn = { harness: "opencode", state: "unknown" };
  if (opencode.ok) {
    const rows = stripVTControlCharacters(`${opencode.stdout}\n${opencode.stderr}`).split("\n");
    const stored = rows.filter(row => /\s{2,}stored\s*$/.test(row)).length;
    const env = rows.filter(row => /\s{2,}environment\s*$/.test(row)).length;
    if (stored || env) {
      o.state = "signed-in";
      o.detail = [stored ? `${stored} stored` : "", env ? `${env} from env` : ""].filter(Boolean).join(", ");
    }
    // Older clients print section counts instead of a source column.
    else {
      const totals = rows.flatMap(row => {
        const count = row.match(/(?:^|\s)(\d+) (?:credentials?|environment variables?)\s*$/i)?.[1];
        return count === undefined ? [] : [Number(count)];
      });
      const count = totals.reduce((sum, n) => sum + n, 0);
      if (count > 0) Object.assign(o, { state: "signed-in", detail: `${count} credential entries` });
      else if (totals.length >= 2) Object.assign(o, { state: "signed-out", next: "opencode auth login" });
    }
  }
  const unchecked = ["grok", "kimi", "pi", "cursor", "antigravity", "devin"].flatMap(harness =>
    Bun.which(harness, { PATH: context.env.PATH ?? "", cwd: context.cwd })
      ? [{ harness, state: "unknown" as const }]
      : []);
  return [c, x, o, ...unchecked];
}
