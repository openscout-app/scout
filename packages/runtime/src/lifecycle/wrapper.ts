/** Render the nonblocking step-1 hook. The script never invokes the Scout CLI. */
export function lifecycleWrapper(socketPath: string): string {
  const socket = `'${socketPath.replace(/'/g, `'\\''`)}'`;
  return [
    "#!/bin/sh",
    "# Scout lifecycle hook. `scout hooks remove` takes it out.",
    "input=$(cat 2>/dev/null) 2>/dev/null",
    `(printf '%s' "$input" | curl -sf -m 1 --unix-socket ${socket} -H 'content-type: application/json' --data-binary @- "http://scout/v1/lifecycle/raw?harness=$1&point=$2") >/dev/null 2>&1 &`,
    "exit 0",
    "",
  ].join("\n");
}
