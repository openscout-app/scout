/**
 * The on-disk record of a direct fallback run. The runtime did not take the
 * ask, so this file is what keeps it: the runtime imports every finished
 * receipt it has not recorded yet. It holds request text, so only the owner
 * can read it, and credentials Scout recognizes are masked first.
 */
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { ScoutFallbackRunReceipt, ScoutFallbackRunReport } from "@openscout/protocol";
import { deriveOpenScoutInstanceLayout } from "@openscout/runtime/instance";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

function fallbackReceiptsDirectory(env: NodeJS.ProcessEnv): string {
  const explicit = env.OPENSCOUT_CONTROL_HOME?.trim();
  if (explicit) return join(explicit, "state", "fallback-receipts");
  const home = env.HOME?.trim() || homedir();
  const layout = deriveOpenScoutInstanceLayout({ env, home });
  return layout.isProd
    ? join(env.OPENSCOUT_SUPPORT_DIRECTORY?.trim() || join(home, ".openscout", "state"), "fallback-receipts")
    : join(layout.controlHome, "state", "fallback-receipts");
}

export function redactFallbackRun(run: ScoutFallbackRunReport): ScoutFallbackRunReport {
  return {
    ...run,
    ...(run.body !== undefined ? { body: redactSecrets(run.body) } : {}),
    ...(run.output !== undefined ? { output: redactSecrets(run.output) } : {}),
    ...(run.error !== undefined ? { error: redactSecrets(run.error) } : {}),
  };
}

export interface FallbackReceiptFile {
  /** Where the receipt is, once a write has succeeded. */
  readonly path: string | undefined;
  write(receipt: Omit<ScoutFallbackRunReceipt, "schemaVersion" | "mode">): Promise<void>;
}

/** Receipts are best effort: a full disk must not stop the run or hide its answer. */
export function createFallbackReceipt(env: NodeJS.ProcessEnv): FallbackReceiptFile {
  const name = `fallback-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
  let written: string | undefined;
  return {
    get path() { return written; },
    async write(receipt) {
      let temporary: string | undefined;
      try {
        const directory = fallbackReceiptsDirectory(env);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
        const path = join(directory, name);
        temporary = `${path}.tmp`;
        const content: ScoutFallbackRunReceipt = { schemaVersion: 2, mode: "direct_fallback", ...receipt };
        await writeFile(temporary, `${JSON.stringify(content, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, path);
        written = path;
      } catch {
        if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
  };
}
