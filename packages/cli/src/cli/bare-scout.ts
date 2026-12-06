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
