/**
 * The guide: what a bare `scout` opens in a terminal.
 *
 * It is not a harness and runs no inference of its own. Each question goes to
 * the operator's own Claude Code or Codex through the same one-shot path as
 * `scout -p`, with a short brief on Scout and this host's live state: the
 * version, whether the runtime answers, the doctor checks, and the command
 * list. The model gets no tools; it answers from that context and says so
 * when it cannot.
 *
 * Most people ask what Scout does, how to start, and why something is not
 * working, so the doctor checks start as the guide opens and are ready by the
 * first question.
 */

import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { ONE_SHOT_DEFAULT_MODELS } from "@openscout/runtime/harnesses";
import { createLocalAgentClient, type LocalAgentClient } from "@openscout/agent-sessions/local";

import type { ScoutCommandContext } from "./context.ts";
import {
  assessDoctorChecks,
  DOCTOR_CHECK_NAMES,
  renderDoctorAssessment,
  renderDoctorCheck,
  runDoctorCheck,
  type DoctorCheck,
} from "./doctor-checks.ts";
import { renderScoutHelp } from "./help.ts";
import {
  findGuideCommand,
  GUIDE_COMMANDS,
  suggestGuideCommand,
  type GuideCommand,
  type GuideCommandDependencies,
  type GuideIO,
} from "./guide-commands.ts";
import {
  FOOTER,
  footerSafe,
  lineReader,
  lines,
  paint,
  pinFooter,
  plain,
  readKey,
  renderAnswer,
  renderCommandList,
  slashCompleter,
  spinner,
  t,
  type Line,
} from "./guide-frame.ts";

export { renderGuideModels, renderGuideQuota, type GuideHarness } from "./guide-commands.ts";

/** What the model is told about its job. Facts come from the context block. */
export const GUIDE_SYSTEM = [
  "You are the guide inside the `scout` command line. Someone typed `scout` in a terminal and is asking about Scout.",
  "",
  "About Scout: Scout is a local runtime that coordinates the coding agents a developer already uses (Claude Code, Codex and other harnesses) on their own machine. People keep their agent tools and provider plans; Scout adds one model for identity, routing, asks and replies, and durable work. The `scout` CLI, the MCP server and the terminal UI are its interface. Mesh links runtimes across the same person's trusted machines. Phone and desktop apps are separate clients. Scout is for high-trust local developer use; never claim enterprise, compliance or multi-tenant readiness.",
  "",
  "How to answer:",
  "- Plain terminal text. No markdown headings, tables or bold. Short paragraphs or short lists. Under 180 words unless asked for more.",
  "- Put commands on their own line, indented two spaces, exactly as they should be typed.",
  "- Only name commands and flags that appear in the command list in the context. If you are not sure, say so and point to `scout <command> --help` or https://openscout.app/docs.",
  "- Answer only what was asked. Bring up the doctor results only when the question is about setup, health or something not working.",
  "- For those questions, use the doctor results in the context. Name the failing check and give its next step. Do not guess causes the results do not show.",
  "- You cannot run anything. Never say you ran, changed or fixed something. Tell the person what to run.",
  "- Say \"runtime\", not \"broker\".",
].join("\n");

export type GuideTurn = { question: string; answer: string };

export type GuideContext = {
  version: string;
  runtime: "up" | "down";
  checks: DoctorCheck[] | null;
  help: string;
  cwd: string;
  platform: string;
};

/** The prompt for one question: the host's state, the last few turns, then the question. */
export function buildGuidePrompt(question: string, context: GuideContext, history: GuideTurn[]): string {
  const doctor = context.checks
    ? [...context.checks.map(renderDoctorCheck), renderDoctorAssessment(context.checks)].join("\n")
    : "Doctor checks did not finish; say so if the question needs them.";
  const earlier = history.slice(-3).map(turn => `Q: ${turn.question}\nA: ${turn.answer}`).join("\n\n");
  return [
    "<context>",
    `scout version: ${context.version}`,
    `platform: ${context.platform}`,
    `current folder: ${context.cwd}`,
    `runtime: ${context.runtime === "up" ? "answering" : "not answering"}`,
    "",
    "doctor:",
    doctor,
    "",
    "command list:",
    context.help,
    "</context>",
    ...(earlier ? ["", "<earlier>", earlier, "</earlier>"] : []),
    "",
    question,
  ].join("\n");
}

const color = () => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

export function renderGuideHeader(version: string, runtime: "up" | "down"): string {
  const on = color();
  const light = paint("●", runtime === "up" ? "ember" : "fault", on);
  const state = runtime === "up" ? "runtime answering" : "runtime not answering";
  const bold = (text: string) => (on ? `\x1b[1m${text}\x1b[22m` : text);
  return [
    "",
    `  ${bold("scout")} ${paint(version, "ash", on)}  ${light} ${paint(state, "ash", on)}`,
    `  ${paint("Ask what Scout does, how to start, or what's broken. Answers use your own Claude or Codex.", "ash", on)}`,
    `  ${paint("/", "smoke", on)}${paint(" for commands, ", "ash", on)}${paint("/feedback", "smoke", on)}${paint(" to tell us what broke.", "ash", on)}`,
    "",
  ].join("\n");
}

export type GuideInput =
  | { kind: "quit" }
  | { kind: "empty" }
  | { kind: "list" }
  | { kind: "command"; name: string; args: string }
  | { kind: "ask"; question: string };

/** Blank lines wait; `exit` or Ctrl-D leaves; `/` lists; `/name words` runs a command; anything else is a question. */
export function resolveGuideInput(line: string): GuideInput {
  const text = line.trim();
  if (!text) return { kind: "empty" };
  if (["exit", "quit", "/exit", "/quit", "q"].includes(text)) return { kind: "quit" };
  if (text === "/" || text === "/help" || text === "?") return { kind: "list" };
  const slash = text.match(/^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i);
  if (slash) return { kind: "command", name: slash[1]!.toLowerCase(), args: (slash[2] ?? "").trim() };
  return { kind: "ask", question: text };
}

export type GuideDependencies = GuideCommandDependencies & {
  runtimeUp?: () => Promise<boolean>;
  checks?: () => Promise<DoctorCheck[]>;
  /** Answers one question in the guide's session. Defaults to a Codex session opened through agent-sessions. */
  answer?: (input: { prompt: string; signal: AbortSignal }) => Promise<{ text: string; harness: string; model: string }>;
};

async function defaultRuntimeUp(context: ScoutCommandContext): Promise<boolean> {
  try {
    await requestScoutBrokerJson(context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(), "/health", {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(3_000),
    });
    return true;
  } catch {
    return false;
  }
}

/** What an unknown `/name` prints: the closest command, or the way to the list. */
export function unknownCommandLines(name: string, commands: GuideCommand[] = GUIDE_COMMANDS): Line[] {
  const near = suggestGuideCommand(name, commands);
  return [[
    t(`No /${name} here. `, "ash"),
    ...(near ? [t("Did you mean ", "ash"), t(`/${near.id}`, "ember"), t("? ", "ash")] : []),
    t("/", "smoke"), t(" lists them all.", "ash"),
  ]];
}

/** Indent two spaces and wrap at a readable width, keeping list and command indents. */
export function indent(text: string, columns = process.stdout.columns ?? 80): string {
  const width = Math.max(40, Math.min(columns - 4, 88));
  const out: string[] = [];
  for (const raw of text.trim().split("\n")) {
    if (!raw.trim()) { out.push(""); continue; }
    const lead = raw.match(/^\s*(?:[-*] |\d+\. )?/)![0];
    const hang = " ".repeat(lead.length);
    if (lead.length >= 2 && !/[-*\d]/.test(lead)) { out.push(`  ${raw}`); continue; } // commands stay whole
    let line = lead;
    for (const word of raw.slice(lead.length).split(/\s+/)) {
      if (line.trim() && (line + word).length > width) { out.push(`  ${line.trimEnd()}`); line = hang; }
      line += `${word} `;
    }
    out.push(`  ${line.trimEnd()}`);
  }
  return out.join("\n");
}

export async function runScoutGuide(
  context: ScoutCommandContext,
  version: string,
  dependencies: GuideDependencies = {},
  commands: GuideCommand[] = GUIDE_COMMANDS,
): Promise<void> {
  // Probe the runtime before the doctor checks start: they can hold the event
  // loop long enough to time the probe out and report a healthy runtime down.
  const runtime = (await (dependencies.runtimeUp ?? (() => defaultRuntimeUp(context)))()) ? "up" : "down";
  const checksPromise = (dependencies.checks ?? (() => Promise.all(
    DOCTOR_CHECK_NAMES.map(name => runDoctorCheck(name, { cwd: context.cwd, env: context.env })),
  )))().catch(() => null);
  const on = color();
  const history: GuideTurn[] = [];
  const session = dependencies.answer ? null : guideSession(context);
  const answerQuestion = dependencies.answer ?? session!.answer;

  // Full screen in a real terminal; SCOUT_GUIDE=plain keeps the line-by-line guide.
  if (process.stdout.isTTY && process.stdin.isTTY && context.env.SCOUT_GUIDE !== "plain" && context.env.TERM !== "dumb") {
    const { startGuideApp } = await import("./guide-app.ts");
    let last: GuideIO["last"] = null;
    const app = startGuideApp({
      version,
      runtime,
      commands,
      makeIO: (_command, args, hooks) => ({ context, runtime, args, last, deps: dependencies, ...hooks }),
      onAnswer: (input, text) => { last = { input, text }; },
      ask: async (question, signal) => {
        const checks = await checksPromise;
        try {
          const result = await answerQuestion({
            prompt: buildGuidePrompt(question, {
              version, runtime, checks, help: renderScoutHelp(version, true), cwd: context.cwd, platform: `${process.platform} ${process.arch}`,
            }, []),
            signal,
          });
          history.push({ question, answer: result.text.trim() });
          return { text: result.text, meta: `${result.harness} · ${result.model}` };
        } catch (error) {
          throw new Error(signal.aborted ? "Stopped." : noHarnessHint(error instanceof Error ? error.message : String(error)));
        }
      },
    });
    try { await app.done?.(); } finally { await session?.close(); }
    return;
  }

  process.stdout.write(`${renderGuideHeader(version, runtime)}\n`);
  const footer = pinFooter(FOOTER);
  const reader = lineReader(slashCompleter(commands.flatMap(c => [c.id, ...(c.aliases ?? [])])), footerSafe(process.stdout, footer.redraw));
  const prompt = `  ${paint("›", "ember", on)} `;
  let last: GuideIO["last"] = null;
  try {
    while (true) {
      const raw = await reader.read(prompt);
      if (raw === null) break; // Ctrl-C or Ctrl-D at the prompt leaves.
      const input = resolveGuideInput(raw);
      if (input.kind === "quit") break;
      if (input.kind === "empty") continue;
      if (input.kind === "list") {
        process.stdout.write(renderAnswer(renderCommandList(commands), undefined, on));
        continue;
      }
      if (input.kind === "command") {
        const command = findGuideCommand(input.name, commands);
        if (!command) {
          process.stdout.write(renderAnswer(unknownCommandLines(input.name, commands), undefined, on));
          continue;
        }
        let stop = command.reading ? spinner(command.reading) : () => {};
        const quiet = () => { stop(); stop = () => {}; };
        let cli = command.cli;
        const io: GuideIO = {
          context, runtime, args: input.args, last, deps: dependencies,
          setCli: value => { cli = value; },
          print: out => { quiet(); process.stdout.write(renderAnswer(out, undefined, on)); },
          key: () => { quiet(); return readKey(); },
          read: label => { quiet(); return reader.read(`  ${paint(label, "ash", on)} `); },
        };
        let out: Line[];
        try {
          out = await command.run(io);
        } catch (error) {
          out = lines(`Couldn't read that: ${error instanceof Error ? error.message : String(error)}`, "fault");
        }
        quiet();
        process.stdout.write(renderAnswer(out, cli, on));
        if (command.id !== "feedback") last = { input: raw.trim(), text: plain(out) };
        continue;
      }

      const stop = spinner("thinking…");
      const checks = await checksPromise;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      try {
        const result = await answerQuestion({
          prompt: buildGuidePrompt(input.question, {
            version,
            runtime,
            checks,
            help: renderScoutHelp(version, true),
            cwd: context.cwd,
            platform: `${process.platform} ${process.arch}`,
          }, []),
          signal: controller.signal,
        });
        stop();
        const answer = result.text.trim();
        history.push({ question: input.question, answer });
        last = { input: input.question, text: answer };
        process.stdout.write(`\n${indent(result.text)}\n\n  ${paint(`${result.harness} · ${result.model}`, "ash", on)}\n\n`);
      } catch (error) {
        stop();
        const message = controller.signal.aborted
          ? "Stopped."
          : noHarnessHint(error instanceof Error ? error.message : String(error));
        process.stdout.write(`\n${indent(message)}\n\n`);
      } finally {
        process.off("SIGINT", cancel);
      }
    }
  } finally {
    footer.release();
    await session?.close();
  }
}

/**
 * The guide's one agent session, opened through agent-sessions on first use.
 * Every question is a turn in it, so follow-ups keep their context.
 */
function guideSession(context: ScoutCommandContext) {
  const model = ONE_SHOT_DEFAULT_MODELS.codex;
  let client: Promise<LocalAgentClient> | null = null;
  return {
    async answer({ prompt, signal }: { prompt: string; signal: AbortSignal }) {
      client ??= createLocalAgentClient({ harness: "codex", cwd: context.cwd, systemPrompt: `${GUIDE_SYSTEM}\n\nYou run as Codex (${model}) in a session the scout CLI opened on this machine. Say so if asked which model you are.`, model, warmth: "lazy" });
      const result = await (await client).turn({ input: prompt, timeoutMs: 120_000, signal });
      return { text: result.text, harness: result.harness, model };
    },
    async close() {
      if (client) await (await client.catch(() => null))?.close().catch(() => undefined);
    },
  };
}

export function noHarnessHint(detail: string): string {
  if (/not found|ENOENT|no harness|not installed/i.test(detail)) {
    return [
      "The guide answers through Claude Code or Codex, and neither is set up here.",
      "Install and sign in to one of them, then run scout again. Meanwhile:",
      "  https://openscout.app/docs/quickstart",
    ].join("\n");
  }
  return `Couldn't get an answer: ${detail}`;
}
