/** Version of the hook script. The runtime records it on each event; raise it when the script's contract changes. */
export const LIFECYCLE_HOOK_VERSION = 2;

/**
 * Limits the hook keeps on its spool, so a runtime that stays down cannot fill
 * the disk: at most this many files (staging files included), each at most this
 * many bytes. Together about 128 MB. Concurrent hooks can pass the file count by
 * a few; the runtime also removes staging files left behind.
 */
export const LIFECYCLE_SPOOL_MAX_FILES = 2_000;
export const LIFECYCLE_SPOOL_MAX_BYTES = 64 * 1024;

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Render the nonblocking lifecycle hook. The script never invokes the Scout CLI
 * and always exits 0 at once; the work runs in a background subshell.
 *
 * Each event gets an id before anything is sent: the second it happened and the
 * hook's pid. The post and the spooled copy carry the same id, so the runtime
 * can tell a replay of an event it already took.
 *
 * When the runtime does not take the event, it goes to the spool as one file,
 * `<id>.<harness>.<hook point>.json`, private to the user, staged under `.part`
 * and renamed, so the runtime never reads a partial event. The file holds one
 * header line, `v=<version> pid=<harness pid> agent=<Scout agent>`, then the
 * raw input. The hook builds no JSON.
 */
export function lifecycleWrapper(socketPath: string, spoolPath: string): string {
  const socket = quote(socketPath), spool = quote(spoolPath);
  const agent = "${OPENSCOUT_MANAGED_AGENT:+${OPENSCOUT_AGENT:-}}";
  return [
    "#!/bin/sh",
    `# Scout lifecycle hook ${LIFECYCLE_HOOK_VERSION}. \`scout hooks remove\` takes it out.`,
    "input=$(cat 2>/dev/null) 2>/dev/null",
    "(",
    "  umask 077",
    "  harness=$1 point=$2 id=$(date +%s).$$",
    `  printf '%s' "$input" | curl -sf -m 5 --unix-socket ${socket} -H 'content-type: application/json' \\`,
    `    -H 'x-openscout-hook: ${LIFECYCLE_HOOK_VERSION}' -H "x-openscout-event: $id" -H "x-openscout-pid: $PPID" \\`,
    `    -H "x-openscout-agent: ${agent}" \\`,
    `    --data-binary @- "http://scout/v1/lifecycle/raw?harness=$harness&point=$point" && exit 0`,
    // Measure before writing anything: an event over the limit never touches the disk.
    `  head="v=${LIFECYCLE_HOOK_VERSION} pid=$PPID agent=${agent}"`,
    `  [ "$(printf '%s\\n%s' "$head" "$input" | wc -c)" -le ${LIFECYCLE_SPOOL_MAX_BYTES} ] || exit 0`,
    `  mkdir -p ${spool} || exit 0`,
    `  set -- ${spool}/*`,
    `  [ $# -lt ${LIFECYCLE_SPOOL_MAX_FILES} ] || exit 0`,
    `  file=${spool}/$id.$harness.$point`,
    `  if printf '%s\\n%s' "$head" "$input" > "$file.part"; then`,
    `    mv "$file.part" "$file.json" || rm -f "$file.part"`,
    "  else",
    `    rm -f "$file.part"`,
    "  fi",
    ") >/dev/null 2>&1 &",
    "exit 0",
    "",
  ].join("\n");
}
