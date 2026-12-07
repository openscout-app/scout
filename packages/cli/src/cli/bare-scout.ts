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

export type GuideFlags = { harness?: "claude" | "codex"; model?: string; effort?: string };

const GUIDE_FLAG_NAMES: Record<string, keyof GuideFlags> = {
  "--model": "model", "-m": "model", "--effort": "effort", "--harness": "harness",
};

/** True when a bare `scout` was given only guide flags: `scout --model opus --effort high`. */
export function isGuideFlag(arg: string | undefined): boolean {
  return Boolean(arg && GUIDE_FLAG_NAMES[arg.split("=")[0]!]);
}

/** Reads `--model`, `-m`, `--effort` and `--harness`, as `scout -p` does. Throws on anything else. */
export function parseGuideFlags(args: string[]): GuideFlags {
  const flags: GuideFlags = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const key = GUIDE_FLAG_NAMES[name!];
    if (!key) throw new Error(`The guide takes --model, --effort and --harness; ${arg} is not one of them. Commands come first: scout <command>.`);
    const value = (inline ?? args[++index])?.trim();
    if (!value) throw new Error(`${name} needs a value.`);
    if (key === "harness") {
      if (value !== "claude" && value !== "codex") throw new Error(`--harness must be claude or codex, not ${value}.`);
      flags.harness = value;
    } else {
      flags[key] = key === "effort" ? value.toLowerCase() : value;
    }
  }
  return flags;
}
