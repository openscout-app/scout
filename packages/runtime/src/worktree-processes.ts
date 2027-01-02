import { readdir, readlink } from "node:fs/promises";
import { basename } from "node:path";

import { execSystemFile } from "./system-probes/exec.js";
import { readAllProcessRows } from "./system-probes/ps.js";

export type FolderProcess = {
  pid: number;
  ppid: number | null;
  command: string;
  /** Its working directory. */
  cwd: string;
  /** It is attached to a terminal. */
  terminal: boolean;
};

/** lsof writes a byte it cannot print as `\xNN`, and a backslash as two. */
export function decodeLsofPath(name: string): string {
  if (!name.includes("\\")) return name;
  const bytes: Buffer[] = [];
  for (const part of name.split(/(\\x[0-9a-f]{2}|\\\\)/)) {
    if (part === "\\\\") bytes.push(Buffer.from("\\"));
    else if (/^\\x[0-9a-f]{2}$/.test(part)) bytes.push(Buffer.from(part.slice(2), "hex"));
    else bytes.push(Buffer.from(part));
  }
  return Buffer.concat(bytes).toString("utf8");
}

async function readWorkingDirectories(): Promise<Map<number, string>> {
  const folders = new Map<number, string>();
  if (process.platform === "linux") {
    await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(async (pid) => {
      // Another user's process, or one that has exited.
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
      if (cwd) folders.set(Number(pid), cwd);
    }));
    return folders;
  }
  const { stdout } = await execSystemFile(process.env.OPENSCOUT_LSOF_BIN?.trim() || "lsof",
    ["-w", "-n", "-P", "-d", "cwd", "-Fpn"], { timeoutMs: 10_000, maxStdoutBytes: 16 * 1024 * 1024 });
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid > 0) folders.set(pid, decodeLsofPath(line.slice(1)));
  }
  return folders;
}

function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Every process this user can see, by working directory. Leaves out Git reads
 * that Scout itself is running. Throws when the host cannot say: no answer is
 * not proof that a folder is unused.
 */
export async function readFolderProcesses(): Promise<FolderProcess[]> {
  const folders = await readWorkingDirectories();
  if (folders.size === 0) throw new Error("the host listed no processes");
  // Read the process table second, so that it knows every process listed above
  // that is still running.
  const rows = new Map((await readAllProcessRows(0)).map((row) => [row.pid, row]));
  const scoutRead = (pid: number): boolean => {
    for (let row = rows.get(pid); row && row.ppid > 1; row = rows.get(row.ppid)) {
      const parent = rows.get(row.ppid);
      if (basename(row.comm) === "git" && (row.ppid === process.pid || (parent && basename(parent.comm) === "scoutd"))) return true;
    }
    return false;
  };
  const processes: FolderProcess[] = [];
  for (const [pid, cwd] of folders) {
    const row = rows.get(pid);
    if (scoutRead(pid) || (!row && exited(pid))) continue;
    processes.push({
      pid, cwd,
      ppid: row?.ppid ?? null,
      command: row ? basename(row.comm).replace(/^-/, "") : "process",
      terminal: Boolean(row?.tty),
    });
  }
  return processes;
}
