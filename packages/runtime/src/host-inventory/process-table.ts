/** One `ps` row as host inventory and the app lifecycle read it. */
export type ProcessRecord = {
  pid: number;
  ppid: number;
  command: string;
  args: string;
  /**
   * argv[0] up to the first space. Exact for the supervised services, which
   * rewrite argv[0] to a bare title (`scout-broker`), and best-effort for
   * everything else. Use `argvZeroIs` for identity — never this.
   */
  executable: string;
  /** Seconds since the process started, from `ps -o etimes=`. */
  elapsedSeconds: number;
};

/**
 * `comm` is deliberately absent from the column list. Darwin truncates it to 16
 * characters, so it reports `/Applications/So` for a bundle path and is useless
 * for identity; worse, a truncated path can end mid-space and there is then no
 * way to tell where the column stops and `args` begins. `args` alone is
 * unambiguous because it is the last column.
 */
export const PROCESS_TABLE_ARGS = ["-axo", "pid=,ppid=,etime=,args="] as const;

/**
 * `ps -o etime=` reports `[[dd-]hh:]mm:ss`. Darwin has no `etimes`, so the
 * elapsed time has to be parsed rather than read as an integer.
 */
export function parseElapsedSeconds(value: string): number {
  const match = value.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return Number.NaN;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** Rows of `ps` run with `PROCESS_TABLE_ARGS`. */
export function parseProcessTable(output: string): ProcessRecord[] {
  return String(output).split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/);
    if (!match) return [];
    const args = (match[4] ?? "").trim();
    if (args.length === 0) return [];
    const head = args.split(/\s+/)[0] ?? "";
    return [{
      pid: Number(match[1]),
      ppid: Number(match[2]),
      elapsedSeconds: parseElapsedSeconds(match[3] ?? ""),
      command: head,
      args,
      executable: head,
    }];
  });
}

/**
 * True when argv[0] is exactly `expected`.
 *
 * argv[0] cannot be recovered by splitting `args` on whitespace — a bundle under
 * a path containing a space (`/Applications/My Scout.app/…`) truncates to `/Applications/My`
 * and then matches nothing, so the app is misfiled as foreign and `stop`
 * silently skips the user's own process. Testing the prefix instead of
 * splitting is exact: argv[0] is `expected` iff the args string is `expected`
 * or begins with `expected` followed by a space.
 */
export function argvZeroIs(record: ProcessRecord, expected: string): boolean {
  if (!expected) return false;
  return record.args === expected || record.args.startsWith(`${expected} `);
}
