import { dirname, join } from "node:path";

/** Version of the hook script. The runtime records it on each event; raise it when the script's contract changes. */
export const LIFECYCLE_HOOK_VERSION = 3;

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
 * Render the lifecycle hook wrapper.
 *
 * Normal path: zero-overhead nonblocking background telemetry (`exit 0` at
 * once).
 *
 * Fast-path synchronous session control (`PostToolUse` / `Interrupt` only):
 * checks `<signalsPath>/<sessionId>.pending` via a single POSIX `[ -f ... ]`
 * stat (<0.2 ms when absent). Only when a steer/interrupt is explicitly pending
 * for this exact non-subagent session does it perform a bounded synchronous
 * `POST /v1/sessions/<id>/control/hook-claim?format=hook` to emit
 * `additionalContext` or `{ continue: false, stopReason }` on stdout.
 * `Stop` never blocks (`decision: "block"` is never emitted).
 */
export function lifecycleWrapper(socketPath: string, spoolPath: string, signalsPath?: string): string {
  const socket = quote(socketPath), spool = quote(spoolPath);
  const signals = quote(signalsPath ?? join(dirname(spoolPath), "control-signals"));
  const agent = "${OPENSCOUT_MANAGED_AGENT:+${OPENSCOUT_AGENT:-}}";
  return [
    "#!/bin/sh",
    `# Scout lifecycle hook ${LIFECYCLE_HOOK_VERSION}. \`scout hooks remove\` takes it out.`,
    "input=$(cat 2>/dev/null) 2>/dev/null",
    "harness=$1 point=$2",
    'if [ "$point" = "PostToolUse" ] || [ "$point" = "Interrupt" ]; then',
    `  q='"'`,
    '  case "$input" in',
    '    *"${q}agent_id${q}"*|*"${q}parent_tool_use_id${q}"*|*"${q}subagent_id${q}"*) ;;',
    "    *)",
    '      sid=""',
    '      case "$input" in',
    '        *"${q}session_id${q}"*) sid=${input#*"${q}session_id${q}"}; sid=${sid#*"$q"}; sid=${sid%%"$q"*} ;;',
    '        *"${q}thread_id${q}"*) sid=${input#*"${q}thread_id${q}"}; sid=${sid#*"$q"}; sid=${sid%%"$q"*} ;;',
    '        *"${q}thread-id${q}"*) sid=${input#*"${q}thread-id${q}"}; sid=${sid#*"$q"}; sid=${sid%%"$q"*} ;;',
    "      esac",
    '      case "$sid" in',
    '        ""|*[!A-Za-z0-9._:-]*) ;;',
    "        *)",
    `          if [ -f ${signals}/"$sid.pending" ]; then`,
    '            ev="post_tool_use"',
    '            [ "$point" = "Interrupt" ] && ev="interrupt"',
    `            out=$(curl -sf -m 2 --unix-socket ${socket} -X POST -H 'content-type: application/json' \\`,
    '              --data "{\\"event\\":\\"$ev\\",\\"harness\\":\\"$harness\\"}" \\',
    '              "http://scout/v1/sessions/$sid/control/hook-claim?format=hook" 2>/dev/null)',
    '            [ -n "$out" ] && printf \'%s\\n\' "$out"',
    "          fi",
    "          ;;",
    "      esac",
    "      ;;",
    "  esac",
    "fi",
    "(",
    "  umask 077",
    "  id=$(date +%s).$$",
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
