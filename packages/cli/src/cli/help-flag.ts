/**
 * Checks whether `--help` or `-h` appears before any `--` literal argument separator.
 */
export function hasHelpFlagBeforeSeparator(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/**
 * Checks whether a given flag appears before any `--` literal argument separator.
 */
export function hasFlagBeforeSeparator(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === flag) return true;
  }
  return false;
}
