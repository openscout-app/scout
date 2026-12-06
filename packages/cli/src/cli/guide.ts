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

import { createInterface, type Interface } from "node:readline/promises";

import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  OneShotPromptError,
  runOneShotPrompt,
  type OneShotHarness,
  type OneShotPromptInput,
  type OneShotPromptResult,
} from "@openscout/runtime/harnesses";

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
import { buildProviderUsageReport, type ProviderUsageReport } from "./commands/providers.ts";
import { ONE_SHOT_DEFAULT_MODELS } from "@openscout/runtime/harnesses";
import type { ProviderQuotaRead } from "@openscout/protocol";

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

const tty = (code: string) => (text: string) => process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;
const dim = tty("2");
const ember = tty("38;2;255;133;51");
const bold = tty("1");
const fault = tty("38;2;232;96;80");

export function renderGuideHeader(version: string, runtime: "up" | "down"): string {
  const light = runtime === "up" ? ember("●") : fault("●");
  const state = runtime === "up" ? "runtime answering" : "runtime not answering";
  return [
    "",
    `  ${bold("scout")} ${dim(version)}  ${light} ${dim(state)}`,
    `  ${dim("Ask what Scout does, how to start, or what's broken. Answers use your own Claude or Codex.")}`,
    `  ${dim("/models  what Scout can run · /quota  what your plans have left")}`,
    "",
  ].join("\n");
}

/** Blank lines are ignored; `exit` or Ctrl-D leaves; anything else is a question. */
export function resolveGuideInput(line: string): { kind: "quit" | "empty" | "models" | "quota" } | { kind: "ask"; question: string } {
  const text = line.trim();
  if (!text) return { kind: "empty" };
  if (["exit", "quit", "/exit", "/quit", "q"].includes(text)) return { kind: "quit" };
  if (text === "/models") return { kind: "models" };
  if (text === "/quota") return { kind: "quota" };
  return { kind: "ask", question: text };
}

export type GuideHarness = { id: string; state: string; models: string[]; efforts: string[] };

/** One line a harness: is it ready, and which models Scout can pick for it. */
export function renderGuideModels(harnesses: GuideHarness[], guideOrder: OneShotHarness[]): string {
  if (!harnesses.length) return "Scout found no harnesses here. Install Claude Code or Codex, then run scout again.";
  const width = Math.max(...harnesses.map(h => h.id.length)) + 2;
  const lines = ["Harnesses Scout can start, and the models it can pick for each:", ""];
  for (const h of harnesses) {
    const room = 92 - width - 12;
    let models = h.models.length ? "" : "default model only";
    for (const [index, model] of h.models.entries()) {
      const rest = h.models.length - index - 1;
      const next = `${models ? `${models} · ` : ""}${model}`;
      if (next.length + (rest ? ` · +${rest} more`.length : 0) > room) { models += ` · +${h.models.length - index} more`; break; }
      models = next;
    }
    lines.push(`${h.id.padEnd(width)}${h.state.padEnd(12)}${h.state === "ready" ? models : ""}`);
  }
  const order = (guideOrder.length ? guideOrder : (["claude", "codex"] as OneShotHarness[]))
    .map(h => `${h} · ${ONE_SHOT_DEFAULT_MODELS[h]}`).join(", then ");
  lines.push("", `The guide answers with ${order}.`);
  return lines.join("\n");
}

/** What each plan has left, from what the runtime has observed. Unknown is said, never shown as zero. */
export function renderGuideQuota(report: ProviderUsageReport): string {
  if (report.availability === "unknown" || !report.providers.length) {
    return [
      "Scout has no quota readings yet. Unknown is not zero: Scout learns quota only",
      "when a Claude or Codex session reports it, and it never polls your accounts.",
      "Until then the guide tries Claude first, then Codex.",
    ].join("\n");
  }
  const lines: string[] = [];
  if (report.availability === "stale") lines.push("These readings are over an hour old; treat them as history.", "");
  for (const pool of report.providers) {
    lines.push(`${pool.label}${pool.plan ? ` · ${pool.plan}` : ""}`);
    for (const w of pool.windows) {
      lines.push(`  ${w.label.padEnd(10)}${String(Math.round(w.usedPercent)).padStart(3)}% used   resets ${w.resetIn || w.resetAtLocal}   ${w.freshness.label}`);
    }
  }
  return lines.join("\n");
}

export type GuideDependencies = {
  harnesses?: () => Promise<GuideHarness[]>;
  quota?: () => Promise<ProviderUsageReport>;
  runtimeUp?: () => Promise<boolean>;
  checks?: () => Promise<DoctorCheck[]>;
  answer?: (input: OneShotPromptInput) => Promise<OneShotPromptResult>;
  harnessOrder?: () => Promise<OneShotHarness[]>;
};

async function defaultRuntimeUp(context: ScoutCommandContext): Promise<boolean> {
  try {
    await requestScoutBrokerJson(context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(), "/health", {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(1_500),
    });
    return true;
  } catch {
    return false;
  }
}

async function defaultHarnesses(context: ScoutCommandContext): Promise<GuideHarness[]> {
  const { loadScoutRuntimesReport } = await import("../lib/core/setup/runtimes.ts");
  const report = await loadScoutRuntimesReport(context.cwd, context.env);
  const caps = report.runtimeCapabilities;
  return caps.harnesses.map(h => ({
    id: h.id,
    state: h.state ?? "unknown",
    models: caps.models.filter(m => m.harnesses.includes(h.id)).map(m => m.id),
    efforts: caps.efforts.filter(e => e.harnesses.includes(h.id)).map(e => e.id),
  }));
}

async function defaultQuota(context: ScoutCommandContext): Promise<ProviderUsageReport> {
  const read = await requestScoutBrokerJson<ProviderQuotaRead>(
    context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(),
    "/v1/provider-quotas?limit=200",
    { socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined, signal: AbortSignal.timeout(5_000) },
  );
  return buildProviderUsageReport(read);
}

function spinner(label: string): () => void {
  if (!process.stdout.isTTY) return () => {};
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let index = 0;
  const timer = setInterval(() => {
    process.stdout.write(`\r  ${ember(frames[index++ % frames.length]!)} ${dim(label)}`);
  }, 90);
  return () => {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K");
  };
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
): Promise<void> {
  const checksPromise = (dependencies.checks ?? (() => Promise.all(
    DOCTOR_CHECK_NAMES.map(name => runDoctorCheck(name, { cwd: context.cwd, env: context.env })),
  )))().catch(() => null);
  const runtime = (await (dependencies.runtimeUp ?? (() => defaultRuntimeUp(context)))()) ? "up" : "down";
  process.stdout.write(`${renderGuideHeader(version, runtime)}\n`);

  const history: GuideTurn[] = [];
  const rl: Interface = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let closed = false;
  rl.on("close", () => { closed = true; });
  try {
    while (!closed) {
      let line: string;
      try {
        line = await rl.question(`  ${ember("›")} `);
      } catch {
        break; // Ctrl-C or Ctrl-D at the prompt leaves.
      }
      const input = resolveGuideInput(line);
      if (input.kind === "quit") break;
      if (input.kind === "models" || input.kind === "quota") {
        const stop = spinner(input.kind === "models" ? "reading your harnesses…" : "reading your quota…");
        let text: string;
        try {
          text = input.kind === "models"
            ? renderGuideModels(await (dependencies.harnesses ?? (() => defaultHarnesses(context)))(), await (dependencies.harnessOrder ?? (async () => []))())
            : renderGuideQuota(await (dependencies.quota ?? (() => defaultQuota(context)))());
        } catch (error) {
          text = input.kind === "quota" && runtime === "down"
            ? "Quota comes from the runtime, and it isn't answering."
            : `Couldn't read that: ${error instanceof Error ? error.message : String(error)}`;
        }
        stop();
        process.stdout.write(`\n${text.split("\n").map(line => (line ? `  ${line}` : "")).join("\n")}\n\n`);
        continue;
      }
      if (input.kind !== "ask") continue;

      const stop = spinner("thinking…");
      const checks = await checksPromise;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      try {
        const order = await (dependencies.harnessOrder ?? (async () => []))();
        const result = await (dependencies.answer ?? runOneShotPrompt)({
          prompt: buildGuidePrompt(input.question, {
            version,
            runtime,
            checks,
            help: renderScoutHelp(version, true),
            cwd: context.cwd,
            platform: `${process.platform} ${process.arch}`,
          }, history),
          system: GUIDE_SYSTEM,
          access: "none",
          order,
          timeoutMs: 120_000,
          signal: controller.signal,
          env: context.env,
        });
        stop();
        history.push({ question: input.question, answer: result.text.trim() });
        process.stdout.write(`\n${indent(result.text)}\n\n  ${dim(`${result.harness} · ${result.model}`)}\n\n`);
      } catch (error) {
        stop();
        const message = error instanceof OneShotPromptError
          ? noHarnessHint(error.message)
          : controller.signal.aborted ? "Stopped." : `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
        process.stdout.write(`\n${indent(message)}\n\n`);
      } finally {
        process.off("SIGINT", cancel);
      }
    }
  } finally {
    if (!closed) rl.close();
  }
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
