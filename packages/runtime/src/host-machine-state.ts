/**
 * This host's load, memory, disk and heavy agent work, for `scout hosts` and
 * for the answers a dispatch gets.
 *
 * Load, memory and disk are read on each call and cost no process. Heavy work
 * needs a process list, so it is scanned at most every few seconds, shared by
 * concurrent readers, and left out when the scan is slower than a reader can
 * wait. The host is slowest exactly when this answer matters most.
 */
import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, homedir, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import type { HostMachineState, HostMachineWork, HostMemoryPressure } from "@openscout/protocol";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import { BUILT_IN_HARNESS_CATALOG } from "./harness-adapter/catalog-descriptors.js";
import { readMacHostPressure } from "./host-launch-admission.js";
import { commandBasename, listProcesses, parseEtimeSeconds, readCwd, type RawProcess } from "./tail/discover.js";

/** How far back a spike still counts against a host that reads normal now. */
export const HOST_MEMORY_RECENT_MS = 30 * 60_000;
/** scoutd writes every 5 seconds; an older file is from a stopped scoutd. */
const MEMORY_WATCH_MAX_AGE_MS = 60_000;
const WORK_TTL_MS = 10_000;
/** A caller that does not wait may still use a scan this old. */
const WORK_MAX_AGE_MS = 60_000;
const WORK_WAIT_MS = 1_200;
const HEAVY_CORES = 0.5;
const HEAVY_BYTES = 1024 ** 3;
/** A younger command may be over before a reader acts on it, and is often the read itself. */
const HEAVY_MIN_SECONDS = 10;
const WORK_LIMIT = 8;
const MB = 1024 ** 2;

const HARNESS_COMMANDS: ReadonlySet<string> = new Set(
  BUILT_IN_HARNESS_CATALOG.flatMap((entry) => entry.install?.binary ?? []),
);
const SHELLS = new Set(["bash", "dash", "env", "fish", "nice", "nohup", "sh", "sudo", "time", "timeout", "zsh"]);
const INTERPRETERS = /^(?:bun|deno|node|python[\d.]*|ruby)$/u;
/** Runners whose subcommand says what runs: `bun test`, `cargo build`. */
const RUNNERS = new Set(["bun", "cargo", "go", "npm", "pnpm", "swift", "yarn"]);

/**
 * A name for one command, without its arguments. Arguments can hold paths,
 * prompts and tokens, and this name is sent to other machines.
 */
export function hostToolName(command: string): string {
  const [, first, second] = command.trim().split(/\s+/u);
  const base = commandBasename(command).replace(/^-/u, "");
  if (RUNNERS.has(base) && first && /^[a-z][a-z:-]{0,23}$/u.test(first)) {
    return first === "run" && second && /^[a-z][a-z:-]{0,31}$/u.test(second) ? `${base} run ${second}` : `${base} ${first}`;
  }
  if (INTERPRETERS.test(base) && first && !first.startsWith("-")) {
    const script = commandBasename(first).replace(/\.[cm]?[jt]s$|\.py$|\.rb$/u, "");
    // `node dist/cli.js` says more as `node` than as `cli`.
    if (/^[\w.-]{1,40}$/u.test(script) && !/^(?:cli|index|main|run|server)$/u.test(script)) return script;
  }
  return /^[\w.+-]{1,40}$/u.test(base) ? base : "command";
}

type AgentCommand = { harness: RawProcess; root: RawProcess; members: RawProcess[] };

/** Group processes by the command an agent started: the child of the nearest harness above them. */
function agentCommands(processes: readonly RawProcess[]): AgentCommand[] {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const isHarness = (process: RawProcess) => HARNESS_COMMANDS.has(commandBasename(process.command));
  const commands = new Map<number, AgentCommand>();
  for (const process of processes) {
    if (isHarness(process)) continue;
    let root = process;
    // A pid can be reused between rows, so the walk is bounded, not trusted to end.
    for (let hop = 0; hop < 32; hop += 1) {
      const parent = byPid.get(root.ppid);
      if (!parent || parent === root) break;
      if (isHarness(parent)) {
        const command = commands.get(root.pid) ?? { harness: parent, root, members: [] };
        command.members.push(process);
        commands.set(root.pid, command);
        break;
      }
      root = parent;
    }
  }
  return [...commands.values()];
}

/** What the command runs inside its shells, following the busiest branch of a pipeline. */
function commandTool(command: AgentCommand): string {
  const weigh = (process: RawProcess, hop = 0): { cpu: number; rss: number } => command.members
    .filter((member) => hop < 16 && member.ppid === process.pid)
    .map((child) => weigh(child, hop + 1))
    .reduce((sum, child) => ({ cpu: sum.cpu + child.cpu, rss: sum.rss + child.rss }), { cpu: process.cpuPct ?? 0, rss: process.rssKb ?? 0 });
  let current = command.root;
  for (let hop = 0; hop < 8 && SHELLS.has(commandBasename(current.command).replace(/^-/u, "")); hop += 1) {
    const [busiest] = command.members.filter((member) => member.ppid === current.pid)
      .map((process) => ({ process, ...weigh(process) }))
      .sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
    if (!busiest) break;
    current = busiest.process;
  }
  return hostToolName(current.command);
}

/** The known repo that holds `cwd`: the deepest one, so a nested checkout wins. */
function repoFor(cwd: string | null, roots: readonly string[]): string | null {
  if (!cwd) return null;
  return roots.filter((root) => cwd === root || cwd.startsWith(`${root}/`))
    .reduce<string | null>((best, root) => !best || root.length > best.length ? root : best, null);
}

export async function readHostMachineWork(deps: {
  projectRoots: readonly string[];
  processes?: () => Promise<RawProcess[]>;
  cwd?: (pid: number, etime?: string) => Promise<string | null>;
}): Promise<HostMachineWork[]> {
  const processes = await (deps.processes ?? listProcesses)();
  // The list always holds this process, so an empty one is a failed read, not a quiet host.
  if (processes.length === 0) throw new Error("process list unavailable");
  const heavy = agentCommands(processes)
    .filter((command) => (parseEtimeSeconds(command.root.etime) ?? HEAVY_MIN_SECONDS) >= HEAVY_MIN_SECONDS)
    .map((command) => ({
      command,
      cores: command.members.reduce((sum, member) => sum + (member.cpuPct ?? 0), 0) / 100,
      memoryBytes: command.members.reduce((sum, member) => sum + (member.rssKb ?? 0), 0) * 1024,
    }))
    .filter((item) => item.cores >= HEAVY_CORES || item.memoryBytes >= HEAVY_BYTES)
    .sort((a, b) => b.cores - a.cores || b.memoryBytes - a.memoryBytes)
    .slice(0, WORK_LIMIT);
  return Promise.all(heavy.map(async ({ command, cores, memoryBytes }) => {
    // The harness's folder, not the command's: builds often run from scratch folders.
    const cwd = await (deps.cwd ?? readCwd)(command.harness.pid, command.harness.etime).catch(() => null);
    const elapsed = parseEtimeSeconds(command.root.etime);
    return {
      tool: commandTool(command),
      harness: commandBasename(command.harness.command),
      projectRoot: repoFor(cwd, deps.projectRoots),
      cores: Math.round(cores * 10) / 10,
      memoryBytes,
      runningForMs: elapsed === null ? null : elapsed * 1_000,
    };
  }));
}

/** Repos this node's own sessions declare. The home folder is not one: it would name the person. */
export function hostProjectRoots(snapshot: Pick<RuntimeRegistrySnapshot, "endpoints">, nodeId: string, home = homedir()): string[] {
  const roots = new Set<string>();
  for (const endpoint of Object.values(snapshot.endpoints ?? {})) {
    if (endpoint.nodeId === nodeId && endpoint.projectRoot) roots.add(endpoint.projectRoot);
  }
  return [...roots].filter((root) => root.startsWith("/") && root !== home && !home.startsWith(root.endsWith("/") ? root : `${root}/`));
}

type MemoryState = Omit<HostMachineState["memory"], "totalBytes">;
const UNKNOWN_MEMORY: MemoryState = { pressure: null, availablePercent: null, swapUsedBytes: null, recent: null };

const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

/** scoutd's own reading (`runtime/memory-watch.json`), or null when it is missing, old or malformed. */
export function parseMemoryWatch(text: string, now: number): MemoryState | null {
  let watch: { atMs?: unknown; host?: Record<string, unknown>; recent?: unknown };
  try { watch = JSON.parse(text); } catch { return null; }
  const at = finite(watch?.atMs);
  if (at === null || Math.abs(now - at) > MEMORY_WATCH_MAX_AGE_MS || !watch.host) return null;
  const swapUsedMb = finite(watch.host.swapUsedMb);
  let recent: MemoryState["recent"] = null;
  for (const entry of Array.isArray(watch.recent) ? watch.recent as Array<Record<string, unknown>> : []) {
    const lastAt = finite(entry?.atMs);
    const pressure = entry?.reason === "pressure-critical" ? "critical" as const
      : entry?.reason === "pressure-warn" ? "warning" as const : null;
    if (!pressure || lastAt === null || now - lastAt > HOST_MEMORY_RECENT_MS) continue;
    if (!recent || (pressure === recent.pressure ? lastAt > recent.lastAt : pressure === "critical")) recent = { pressure, lastAt };
  }
  const levels: Record<string, HostMemoryPressure> = { normal: "normal", warn: "warning", critical: "critical" };
  return {
    pressure: levels[String(watch.host.pressure)] ?? null,
    availablePercent: finite(watch.host.availablePercent),
    swapUsedBytes: swapUsedMb === null ? null : swapUsedMb * MB,
    recent,
  };
}

async function readMemory(runtimeDirectory: string, now: number): Promise<MemoryState> {
  if (process.platform === "darwin") {
    const watched = await readFile(join(runtimeDirectory, "memory-watch.json"), "utf8").then((text) => parseMemoryWatch(text, now), () => null);
    // Without scoutd there is no history, only the kernel's current level.
    return watched ?? { ...UNKNOWN_MEMORY, pressure: await readMacHostPressure().catch(() => null) };
  }
  const info = await readFile("/proc/meminfo", "utf8").catch(() => "");
  const kb = (name: string) => finite(Number(info.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, "mu"))?.[1] ?? NaN));
  const [total, available, swapTotal, swapFree] = ["MemTotal", "MemAvailable", "SwapTotal", "SwapFree"].map(kb);
  return {
    ...UNKNOWN_MEMORY,
    availablePercent: total && available !== null ? Math.round((available! / total) * 100) : null,
    swapUsedBytes: swapTotal !== null && swapFree !== null ? (swapTotal! - swapFree!) * 1024 : null,
  };
}

export class HostMachineReader {
  private work: { at: number; items: HostMachineWork[] } | null = null;
  private scan: Promise<void> | null = null;

  constructor(private readonly deps: {
    runtimeDirectory: string;
    /** Repos this node already reports. A command elsewhere is listed without one. */
    projectRoots: () => readonly string[];
    now?: () => number;
    load?: () => number[];
    memory?: (now: number) => Promise<MemoryState>;
    disk?: () => Promise<HostMachineState["disk"]>;
    scanWork?: (projectRoots: readonly string[]) => Promise<HostMachineWork[]>;
    workWaitMs?: number;
  }) {}

  /** With `waitForWork: false` the answer never waits for a process list. */
  async read(options: { waitForWork?: boolean } = {}): Promise<HostMachineState> {
    const now = this.deps.now ?? Date.now;
    const startedAt = now();
    if (!this.work || startedAt - this.work.at >= WORK_TTL_MS) {
      this.scan ??= this.refreshWork(now).finally(() => { this.scan = null; });
      if (options.waitForWork !== false) await this.withinWait(this.scan);
    }
    const [memory, disk] = await Promise.all([
      (this.deps.memory ?? ((at) => readMemory(this.deps.runtimeDirectory, at)))(startedAt).catch(() => UNKNOWN_MEMORY),
      (this.deps.disk ?? (() => this.readDisk()))().catch(() => null),
    ]);
    const observedAt = now();
    const [one, five, fifteen] = (this.deps.load ?? loadavg)();
    return {
      observedAt,
      cpu: {
        cores: availableParallelism(),
        load: process.platform === "win32" || one === undefined ? null : [one, five ?? one, fifteen ?? one],
      },
      memory: { totalBytes: totalmem(), ...memory },
      disk,
      ...(this.work && observedAt - this.work.at <= WORK_MAX_AGE_MS ? { work: this.work.items } : {}),
    };
  }

  private async readDisk(): Promise<HostMachineState["disk"]> {
    const disk = await statfs(this.deps.runtimeDirectory);
    return { freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize };
  }

  private async refreshWork(now: () => number): Promise<void> {
    try {
      const items = await (this.deps.scanWork ?? ((projectRoots) => readHostMachineWork({ projectRoots })))(this.deps.projectRoots());
      this.work = { at: now(), items };
    } catch {
      // The last scan stands until it is too old to show.
    }
  }

  private async withinWait(scan: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([scan, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deps.workWaitMs ?? WORK_WAIT_MS); })]);
    clearTimeout(timer);
  }
}
