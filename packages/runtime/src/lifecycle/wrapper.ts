/** Version of the hook script. The runtime records it on each event; raise it when the script's contract changes. */
export const LIFECYCLE_HOOK_VERSION = 2;

/** Limits the hook keeps on its spool, so a runtime that stays down cannot fill the disk. */
export const LIFECYCLE_SPOOL_MAX_FILES = 5_000;
export const LIFECYCLE_SPOOL_MAX_BYTES = 256 * 1024;

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Render the nonblocking lifecycle hook. The script never invokes the Scout CLI
 * and always exits 0 at once; the work runs in a background subshell.
 *
 * It posts the harness input to the runtime. When the runtime does not take it
 * (down, restarting, or failing), the input goes to the spool as one file per
 * event, written under a temporary name and renamed, so the runtime never reads
 * a partial event. The file name carries everything else the runtime needs:
 * `<epoch seconds>.<hook pid>.<harness>.<hook point>.json`. The runtime orders
 * spooled events by file modification time and replays them.
 */
export function lifecycleWrapper(socketPath: string, spoolPath: string): string {
  const socket = quote(socketPath), spool = quote(spoolPath);
  return [
    "#!/bin/sh",
    `# Scout lifecycle hook ${LIFECYCLE_HOOK_VERSION}. \`scout hooks remove\` takes it out.`,
    "input=$(cat 2>/dev/null) 2>/dev/null",
    "(",
    "  harness=$1 point=$2",
    `  printf '%s' "$input" | curl -sf -m 1 --unix-socket ${socket} -H 'content-type: application/json' \\`,
    `    -H 'x-openscout-hook: ${LIFECYCLE_HOOK_VERSION}' -H "x-openscout-pid: $PPID" \\`,
    `    \${OPENSCOUT_MANAGED_AGENT:+-H "x-openscout-agent: \${OPENSCOUT_AGENT:-}"} \\`,
    `    --data-binary @- "http://scout/v1/lifecycle/raw?harness=$harness&point=$point" && exit 0`,
    `  [ \${#input} -le ${LIFECYCLE_SPOOL_MAX_BYTES} ] || exit 0`,
    `  mkdir -p ${spool} || exit 0`,
    `  set -- ${spool}/*.json`,
    `  [ $# -lt ${LIFECYCLE_SPOOL_MAX_FILES} ] || exit 0`,
    `  file=${spool}/$(date +%s).$$.$harness.$point`,
    `  printf '%s' "$input" > "$file.part" && mv "$file.part" "$file.json"`,
    ") >/dev/null 2>&1 &",
    "exit 0",
    "",
  ].join("\n");
}
