import { readdirSync } from "node:fs";

/** Optional harness stores need not exist. A present but unreadable store is a failed scan. */
export function emptyIfMissing(error: unknown): [] {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
  throw error;
}

export function discoveryDirectoryEntries(path: string): string[] {
  try { return readdirSync(path); }
  catch (error) { return emptyIfMissing(error); }
}
