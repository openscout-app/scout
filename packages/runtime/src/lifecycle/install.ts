import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { antigravityAdapter } from "./adapters/antigravity.js";
import { claudeAdapter } from "./adapters/claude.js";
import { lifecycleLastEvent } from "./index.js";
import { applyLifecycleSettings, lifecycleHookCommand, lifecycleSettingsCommands, removeLifecycleSettings } from "./settings.js";
import type { LifecycleHarness, LifecyclePoint } from "./types.js";
import { lifecycleWrapper } from "./wrapper.js";

export const LIFECYCLE_HOOK_WRAPPER = "openscout-lifecycle.sh";

/** The text Scout writes when it creates a settings file; remove deletes a file left exactly like this. */
const CREATED_SETTINGS = "{}\n";

export type LifecyclePointState = "applied" | "absent" | "stale" | "via-permission-entry" | "broker";

export type LifecyclePointStatus = {
  harness: LifecycleHarness;
  point: LifecyclePoint;
  hook: string;
  state: LifecyclePointState;
  lastEventAt: number | null;
  detail?: string;
};

/** One file Scout would write or delete. `null` means the file is absent. */
export type LifecycleChange = { path: string; before: string | null; after: string | null };

export type LifecycleHooksOptions = {
  settingsPath: string;
  wrapperPath: string;
  socketPath: string;
};

async function readText(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

/**
 * Hold `lock` (a folder: mkdir is atomic) while `fn` runs, so Scout's own
 * writers, the runtime's refresh and the CLI's apply or remove, take turns.
 * The holder writes its token inside and releases only a lock that still holds
 * it. A lock older than ten seconds belongs to a process that died: it is moved
 * aside in one rename, so only one waiter takes it over. Waiting has one deadline.
 */
async function withLock<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  await mkdir(dirname(lock), { recursive: true });
  for (;;) {
    try { await mkdir(lock); await writeFile(join(lock, "owner"), token); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() > deadline) throw new Error(`Another Scout process is changing lifecycle hooks (${lock}); try again.`);
      const age = await stat(lock).then(found => Date.now() - found.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) {
        const aside = `${lock}.stale-${token}`;
        if (await rename(lock, aside).then(() => true, () => false)) await rm(aside, { recursive: true, force: true });
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  try { return await fn(); } finally {
    if ((await readText(join(lock, "owner")).catch(() => null)) === token) await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Write `next` only if the file still holds `before`, in one rename. A write
 * follows a symlink and replaces its target; a delete removes the entry
 * itself, so a shared target stays for whoever else links it. The new file
 * gets `mode`, or keeps the old file's mode, before it takes the old one's
 * place, so a reader never sees it half-written or with the wrong mode.
 * Callers hold the hooks lock.
 */
async function writeIfUnchanged(path: string, before: string | null, next: string | null, fixedMode?: number): Promise<boolean> {
  {
    if ((await readText(path)) !== before) return false;
    if (next === null) { await rm(path, { force: true }); return true; }
    const target = before !== null ? await realpath(path) : path;
    const mode = fixedMode ?? (before !== null ? (await stat(target)).mode & 0o777 : 0o644);
    await mkdir(dirname(target), { recursive: true });
    const temp = join(dirname(target), `.${basename(target)}.scout-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, next, { encoding: "utf8", mode, flag: "wx" });
      await chmod(temp, mode);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return true;
  }
}

/**
 * Scout's lifecycle hooks in harness settings. Claude Code gets the silent
 * wrapper on every point its adapter declares safe. Antigravity is reached
 * through Scout's existing permission entry, and Scout-launched sessions
 * through the broker, so neither has settings of its own here.
 */
export class LifecycleHooks {
  constructor(private readonly options: LifecycleHooksOptions) {}

  get wrapperPath(): string { return this.options.wrapperPath; }

  /** Where the hook keeps events the runtime did not take, beside the hook script. */
  get spoolPath(): string { return join(dirname(this.options.wrapperPath), "spool"); }

  /** Lightweight signal markers checked in <0.2ms before making synchronous control claims. */
  get controlSignalsPath(): string { return join(dirname(dirname(this.options.wrapperPath)), "control-signals"); }

  private wrapperText(): string { return lifecycleWrapper(this.options.socketPath, this.spoolPath, this.controlSignalsPath); }

  private desiredCommand(hook: string): string { return lifecycleHookCommand(this.options.wrapperPath, "claude", hook); }

  /**
   * One lock for every change Scout makes to its hooks, in the runtime folder
   * above the hooks folder, which remove never deletes. Apply, remove and
   * refresh each hold it from first read to last write.
   */
  private get lockPath(): string { return join(dirname(dirname(this.options.wrapperPath)), ".lifecycle-hooks.lock"); }

  /**
   * Bring an installed hook script up to date with this runtime. The script is
   * Scout's own file, so this needs no consent; harness settings are left alone,
   * and a script that is not installed stays absent. Returns true when it wrote.
   */
  async refreshScript(): Promise<boolean> {
    return withLock(this.lockPath, async () => {
      const current = await readText(this.options.wrapperPath);
      if (current === null || current === this.wrapperText()) return false;
      return writeIfUnchanged(this.options.wrapperPath, current, this.wrapperText(), 0o755);
    });
  }

  /** Every lifecycle point of every harness, and how it is reached. */
  async status(options: { harness?: "claude" | "antigravity"; permissionApplied?: (harness: "antigravity") => boolean } = {}): Promise<LifecyclePointStatus[]> {
    const out: LifecyclePointStatus[] = [];
    if (!options.harness || options.harness === "claude") {
      const adapter = claudeAdapter("");
      const text = await readText(this.options.settingsPath);
      const commands = text === null ? {} : lifecycleSettingsCommands(text);
      const wrapper = await readText(this.options.wrapperPath);
      for (const [point, hook] of Object.entries(adapter.points) as Array<[LifecyclePoint, string]>) {
        const found = commands[hook] ?? [];
        let state: LifecyclePointState = "absent";
        let detail: string | undefined;
        if (found.length > 0) {
          state = "applied";
          if (found.length > 1) detail = "More than one Scout lifecycle entry.";
          else if (found[0] !== this.desiredCommand(hook)) detail = "The entry runs a different script.";
          else if (wrapper === null) detail = "The hook script is missing.";
          else if (wrapper !== this.wrapperText()) detail = "The hook script is out of date or points at a different broker socket.";
          if (detail) state = "stale";
        }
        out.push({ harness: "claude", point, hook, state, lastEventAt: lifecycleLastEvent("claude", point), ...(detail ? { detail } : {}) });
      }
    }
    if (!options.harness || options.harness === "antigravity") {
      const adapter = antigravityAdapter("");
      const applied = options.permissionApplied?.("antigravity") ?? false;
      for (const [point, hook] of Object.entries(adapter.points) as Array<[LifecyclePoint, string]>) {
        out.push({
          harness: "antigravity", point, hook, state: applied ? "via-permission-entry" : "absent",
          lastEventAt: lifecycleLastEvent("antigravity", point),
          ...(applied ? {} : { detail: "Antigravity events come from Scout's permission entry, which is not applied." }),
        });
      }
    }
    return out;
  }

  /** The files apply or remove would write. Nothing is written. */
  async plan(action: "apply" | "remove"): Promise<LifecycleChange[]> {
    const settingsBefore = await readText(this.options.settingsPath);
    const wrapperBefore = await readText(this.options.wrapperPath);
    const changes: LifecycleChange[] = [];
    if (action === "apply") {
      const base = settingsBefore ?? CREATED_SETTINGS;
      const commands = lifecycleSettingsCommands(base);
      // A stale or duplicate entry is taken out first, so apply always ends in one entry per point.
      const stale = Object.entries(commands).some(([hook, found]) => found.length !== 1 || found[0] !== this.desiredCommand(hook));
      const after = applyLifecycleSettings(stale ? removeLifecycleSettings(base, "claude") : base, "claude", this.options.wrapperPath);
      if (after !== settingsBefore) changes.push({ path: this.options.settingsPath, before: settingsBefore, after });
      if (wrapperBefore !== this.wrapperText()) changes.push({ path: this.options.wrapperPath, before: wrapperBefore, after: this.wrapperText() });
    } else {
      if (settingsBefore !== null) {
        const removed = removeLifecycleSettings(settingsBefore, "claude");
        const after = removed === CREATED_SETTINGS && removed !== settingsBefore ? null : removed;
        if (after !== settingsBefore) changes.push({ path: this.options.settingsPath, before: settingsBefore, after });
      }
      if (wrapperBefore !== null) changes.push({ path: this.options.wrapperPath, before: wrapperBefore, after: null });
    }
    return changes;
  }

  /** Apply or remove, retrying when a settings file changes under Scout. Returns what changed. */
  async run(action: "apply" | "remove"): Promise<LifecycleChange[]> {
    return withLock(this.lockPath, () => this.runLocked(action));
  }

  private async runLocked(action: "apply" | "remove"): Promise<LifecycleChange[]> {
    // The harness may still edit its settings meanwhile; each write checks and retries.
    for (let attempt = 0; attempt < 3; attempt++) {
      const changes = await this.plan(action);
      let raced = false;
      for (const change of changes) {
        const script = change.path === this.options.wrapperPath;
        // Hooks may be running the script: replace it whole, already executable.
        if (!(await writeIfUnchanged(change.path, change.before, change.after, script ? 0o755 : undefined))) { raced = true; break; }
        // The hooks folder goes too, unless it still holds spooled events.
        if (script && change.after === null) await rmdir(dirname(change.path)).catch(() => undefined);
      }
      if (!raced) return changes;
    }
    throw new Error(`${this.options.settingsPath} kept changing while Scout edited it; try again.`);
  }

}
