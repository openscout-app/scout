import {
  submitDiagnosticReport,
  formatDiagnosticReceipt,
  reporterHarness,
  type DiagnosticReporter,
  findNearestProjectRoot,
} from "@openscout/runtime/setup";
import { detectRexBlockHarness } from "@openscout/runtime";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename } from "node:path";
import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const FLAGS = ["--local-only", "--diagnostics", "--note-only"];

export async function runReportCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  await run(context, args, true);
}
export async function runFeedbackCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  await run(context, args, false);
}

export function renderReportCommandHelp(): string {
  return [
    "Usage: scout report [note] [--image <path> ...] [--local-only]",
    "       scout feedback <note> [--image <path> ...] [--diagnostics] [--local-only]",
    "       scout feedback --file <path>     (the note is the file's contents)",
    "       scout feedback -                  (the note is read from stdin)",
    "       --image <path>                    Attach a PNG/JPEG/WebP screenshot (repeatable, up to 4)",
    "       --note-only                       Feedback only. Omit host, collector and sender details. No images or diagnostics.",
    "",
    "Reports include redacted, bounded service traces and data health; feedback sends only your note unless --diagnostics is set.",
    "Unless --note-only is set, agent feedback also names the sender (OPENSCOUT_AGENT, harness, project, host).",
    "A private local copy is saved before upload. Collection works without the broker.",
  ].join("\n");
}

async function run(context: ScoutCommandContext, args: string[], diagnostics: boolean) {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(renderReportCommandHelp());
    return;
  }
  const words: string[] = [];
  const images: string[] = [];
  let file: string | null = null;
  let fromStdin = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--file" || arg === "--message-file") {
      file = args[i + 1] ?? null;
      if (!file) throw new ScoutCliError(`${arg} needs a path.`);
      i += 1;
    } else if (arg === "--image" || arg === "--screenshot") {
      const imagePath = args[i + 1] ?? null;
      if (!imagePath) throw new ScoutCliError(`${arg} needs a path.`);
      images.push(imagePath);
      i += 1;
    } else if (arg === "-") {
      fromStdin = true;
    } else if (arg.startsWith("--")) {
      if (!FLAGS.includes(arg)) throw new ScoutCliError(`Unknown report option: ${arg}`);
    } else {
      words.push(arg);
    }
  }
  if (args.includes("--note-only") && (diagnostics || args.includes("--diagnostics") || images.length > 0)) {
    throw new ScoutCliError("--note-only feedback cannot include diagnostics or screenshots.");
  }
  // Long notes arrive by file or pipe, so nobody has to paste them through a
  // shell quote — the SSH relay that feedback used to take.
  const body = file ? await readFile(file, "utf8") : fromStdin ? await Bun.stdin.text() : "";
  const message = [words.join(" "), body].map((part) => part.trim()).filter(Boolean).join("\n\n");
  if (!diagnostics && !message) throw new ScoutCliError("Feedback requires a note.");
  const result = await sendFeedback(context, {
    message,
    images,
    diagnostics: diagnostics || args.includes("--diagnostics"),
    localOnly: args.includes("--local-only"),
    noteOnly: args.includes("--note-only"),
  });
  context.output.writeValue(result, formatDiagnosticReceipt);
}

export async function sendFeedback(context: ScoutCommandContext, input: {
  message: string; diagnostics: boolean; localOnly?: boolean; noteOnly?: boolean; images?: string[];
}) {
  return submitDiagnosticReport({
    message: input.message,
    images: input.images,
    diagnostics: input.diagnostics,
    localOnly: input.localOnly,
    version: SCOUT_APP_VERSION,
    client: "cli",
    noteOnly: input.noteOnly,
    reporter: input.noteOnly && !input.diagnostics ? undefined : await cliReporter(context),
  });
}

/** Environment-only (plus fast Rex pane status when inside Rex): feedback must never wait on the broker. */
async function cliReporter(context: ScoutCommandContext): Promise<DiagnosticReporter> {
  const cwd = process.cwd();
  const root = await findNearestProjectRoot(cwd).catch(() => null);
  let harness = reporterHarness(context.env);
  if ((!harness || harness === "scout") && context.env.REX_BLOCK?.trim()) {
    harness = (await detectRexBlockHarness(context.env))?.harness ?? harness;
  }
  return {
    agentName: context.env.OPENSCOUT_AGENT?.trim() || undefined,
    harness,
    project: basename(root ?? cwd),
    host: hostname(),
  };
}
