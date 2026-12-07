/**
 * What a bare `scout` (no command) does.
 *
 * It always opens the guide (`guide.ts`): ask what Scout does, how to start,
 * or what is broken. The guide draws full screen in a terminal and reads line
 * by line anywhere else. Only an explicit choice prints help instead:
 * `--json` or `SCOUT_NO_GUIDE=1`. A command, `-p` or `--help` never gets here.
 */

export type BareScoutInput = {
  stdinIsTty: boolean;
  stdoutIsTty: boolean;
  outputMode: string;
  env: NodeJS.ProcessEnv;
};

export type BareScoutAction = "guide" | "help";

function envFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized) && normalized !== "0" && normalized !== "false";
}

export function bareScoutAction(input: BareScoutInput): BareScoutAction {
  if (input.outputMode === "json") return "help";
  if (envFlag(input.env.SCOUT_NO_GUIDE)) return "help";
  return "guide";
}

export type GuideFlags = {
  harness?: "claude" | "codex";
  model?: string;
  effort?: string;
  /** `scout --continue`: pick up the last guide conversation. */
  continue?: boolean;
  /** `scout "how do I start?"`: the guide opens with this asked. */
  question?: string;
};

const GUIDE_FLAG_NAMES: Record<string, "harness" | "model" | "effort" | "continue"> = {
  "--model": "model", "-m": "model", "--effort": "effort", "--harness": "harness", "--continue": "continue", "-c": "continue",
};

/** True when a bare `scout` was given only guide flags: `scout --model opus --effort high`. */
export function isGuideFlag(arg: string | undefined): boolean {
  return Boolean(arg && GUIDE_FLAG_NAMES[arg.split("=")[0]!]);
}

/**
 * True when words after `scout` read as a question rather than a mistyped
 * command: more than one word (`scout how do I start`, `scout "why is it
 * down"`) or a question mark. One bare word stays an unknown command, so
 * `scout stauts` still gets "did you mean".
 */
export function isGuideQuestion(args: string[]): boolean {
  if (!args.length || args.some(arg => arg.startsWith("-") || arg.startsWith("@"))) return false;
  const words = args.join(" ").trim().split(/\s+/);
  return words.length > 1 || words[0]!.endsWith("?");
}

/**
 * Reads `--model`, `-m`, `--effort`, `--harness` and `--continue`, as `scout -p`
 * does; the words left over are the opening question. Throws on any other flag.
 */
export function parseGuideFlags(args: string[]): GuideFlags {
  const flags: GuideFlags = {};
  const words: string[] = [];
  let literal = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") { words.push(...args.slice(index + 1)); literal = true; break; }
    if (!arg.startsWith("-")) { words.push(arg); continue; }
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const key = GUIDE_FLAG_NAMES[name!];
    if (!key) throw new Error(`The guide takes --model, --effort, --harness and --continue; ${arg} is not one of them. Commands come first: scout <command>.`);
    if (key === "continue") { flags.continue = true; continue; }
    const value = (inline ?? args[++index])?.trim();
    if (!value) throw new Error(`${name} needs a value.`);
    if (key === "harness") {
      if (value !== "claude" && value !== "codex") throw new Error(`--harness must be claude or codex, not ${value}.`);
      flags.harness = value;
    } else {
      flags[key] = key === "effort" ? value.toLowerCase() : value;
    }
  }
  // After `--` the words are the question as given; before it, one bare word is a misplaced command.
  if (words.length && !literal && !isGuideQuestion(words)) {
    throw new Error(`The guide takes --model, --effort, --harness and --continue, then a question; ${words.join(" ")} is not one. Commands come first: scout <command>.`);
  }
  const question = words.join(" ").trim();
  if (question) flags.question = question;
  return flags;
}
