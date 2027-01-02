import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { stripTerminalControls } from "../../lib/ui/terminal/plain.ts";
import { describeHostMachine, describeHostMachineWork } from "../../lib/machine-context.ts";
import type { ScoutMeshOverview } from "../../lib/core/mesh/overview.ts";

type MeshOverviewModule = typeof import("../../lib/core/mesh/overview.ts");

export function renderHostsCommandHelp(): string {
  return [
    "Usage: scout hosts [<host>] [--all] [--json]",
    "",
    "The machines in your mesh, read live (3s each): what each is doing, the projects",
    "it holds, and the ask that starts work there. A machine that does not answer is",
    "shown with the reason and the command to check it, never as idle. A machine that",
    "answers but would refuse an ask says why, and where to run the fix. A machine whose",
    "Scout build differs from this one's says so; --json has `build` and `drift` for each.",
    "",
    "Each machine also reports its load, memory, free disk and the heavy commands that",
    "agents are running there. Check these before you start several agents at once.",
    "Memory names the worst pressure of the last 30 minutes, not only the current level.",
    "",
    "Start work on another machine (never ssh in to launch an agent):",
    "  scout ask --on archie --project ~/renders/arsenal-x --harness codex \"brief\"",
    "",
    "  scout hosts            every machine",
    "  scout hosts archie     one machine, all of its projects",
  ].join("\n");
}

function renderHosts(
  overview: ScoutMeshOverview,
  single: boolean,
  { describeMachineDrift, renderHeldKey, renderMeshFix, renderScoutMeshOverviewLines }: MeshOverviewModule,
): string {
  if (overview.machines.length === 0) return "No machines answered. Check `scout mesh doctor`.";
  if (!single) return renderScoutMeshOverviewLines(overview).join("\n");
  const lines: string[] = [];
  for (const machine of overview.machines) {
    lines.push(machine.local ? `${machine.host} (this machine)` : machine.host);
    for (const key of machine.heldKeys ?? []) lines.push(`  key on hold: ${renderHeldKey(key)}`);
    const drift = describeMachineDrift(machine, overview.localBuild, { localFix: true });
    if (drift) lines.push(`  build: ${drift}`);
    if (machine.reach === "no_answer") {
      lines.push(`  no answer: ${machine.error}`, `  next: ${renderMeshFix(machine)}`);
      continue;
    }
    const a = machine.activity;
    const activeWork = Math.max(a.working, a.runningWork);
    lines.push(`  ${activeWork} working · ${a.liveSessions} live sessions · ${a.agents} agents`);
    if (!machine.machine) lines.push("  machine: unknown (that machine runs an older Scout)");
    else {
      lines.push(`  machine: ${describeHostMachine(machine.machine)}`);
      if (machine.machine.work) lines.push(`  heavy agent work: ${describeHostMachineWork(machine.machine, 8) ?? "none"}`);
    }
    if (!machine.projects) lines.push("  projects: unknown (that machine runs an older Scout)");
    else for (const project of machine.projects.items) {
      lines.push(`  ${project.root}${project.liveSessions ? ` · ${project.liveSessions} live` : ""}`);
    }
    if (machine.projects?.truncated) lines.push(`  …${machine.projects.total - machine.projects.items.length} more`);
    if (machine.ask?.status === "blocked") {
      lines.push(`  can't ask: ${machine.ask.cause}`, `  next: ${renderMeshFix(machine.ask)}`);
      continue;
    }
    if (machine.ask?.status === "ready") lines.push("  asks: allowed");
    if (machine.ask?.status === "untested") lines.push(`  asks: not checked (${machine.ask.cause})`);
    lines.push(`  start work: ${machine.startWork}`);
  }
  return lines.join("\n");
}

export async function runHostsCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(renderHostsCommandHelp());
    return;
  }
  const positional = args.filter((arg) => !arg.startsWith("--") && arg !== "--all");
  const unknown = args.filter((arg) => arg.startsWith("--") && arg !== "--all");
  if (unknown.length > 0) throw new ScoutCliError(`unexpected flag for hosts: ${unknown[0]} (see scout hosts --help)`);
  if (positional.length > 1) throw new ScoutCliError("scout hosts takes at most one host name");
  const machine = positional[0];
  const mesh = await import("../../lib/core/mesh/overview.ts");
  const overview = await mesh.loadScoutMeshOverview({ machine, all: args.includes("--all") });
  context.output.writeValue(overview, (value) => stripTerminalControls(renderHosts(value, Boolean(machine), mesh)));
}
