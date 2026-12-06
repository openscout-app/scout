/**
 * What a bare `scout` (no command) does.
 *
 * In an interactive terminal it opens the guide (`guide.ts`): ask what Scout
 * does, how to start, or what is broken. Everywhere else (pipes, `--json`, CI,
 * or `SCOUT_NO_GUIDE=1`) it prints help, as before.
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
  if (!input.stdinIsTty || !input.stdoutIsTty) return "help";
  if (input.outputMode === "json") return "help";
  if (envFlag(input.env.CI) || envFlag(input.env.SCOUT_NO_GUIDE)) return "help";
  if (input.env.TERM === "dumb") return "help";
  return "guide";
}
