import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readLocalAdminKey } from "./mesh-access-local-auth.js";

export function eventsKeyFile(directory: string): string {
  return join(directory, "runtime", "mcp-events.boot.key");
}

export function sharedMcpKeyFile(directory: string, port: number): string {
  return join(directory, "runtime", `shared-mcp-${port}.boot.key`);
}

/** Publish only after acquiring the listener. No credentials in argv, env or HTTP. */
export function publishLoopbackKey(file: string, key: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, key + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

export function readLoopbackKey(file: string): string {
  return readLocalAdminKey(file)!;
}
