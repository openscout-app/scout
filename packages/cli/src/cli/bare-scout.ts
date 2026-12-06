/**
 * What a bare `scout` (no command) does.
 *
 * In an interactive terminal it opens the TUI, when one is available on this
 * machine without a download. Everywhere else (pipes, `--json`, CI, or
 * `SCOUT_NO_TUI=1`) it prints help, as before. A bare `scout` never downloads
 * the TUI: when it is missing, help ends with the install hint instead.
 */

export type BareScoutInput = {
  stdinIsTty: boolean;
  stdoutIsTty: boolean;
  outputMode: string;
  env: NodeJS.ProcessEnv;
  /** False when `scout tui` would have to download first. */
  tuiAvailable: () => boolean;
};

export type BareScoutAction = "tui" | "help" | "help-with-tui-hint";

function envFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized) && normalized !== "0" && normalized !== "false";
}

export function bareScoutAction(input: BareScoutInput): BareScoutAction {
  if (!input.stdinIsTty || !input.stdoutIsTty) return "help";
  if (input.outputMode === "json") return "help";
  if (envFlag(input.env.CI) || envFlag(input.env.SCOUT_NO_TUI)) return "help";
  if (input.env.TERM === "dumb") return "help";
  return input.tuiAvailable() ? "tui" : "help-with-tui-hint";
}
