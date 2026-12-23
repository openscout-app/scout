import type { ObservedSessionFleetRadar, ObservedSessionRadar } from "@openscout/protocol";
import {
  formatCompactAgeSeconds,
  renderObservedSessionFleetRadar,
  renderObservedSessionRadar,
} from "../../lib/ui/terminal/radar.ts";
export {
  formatCompactAgeSeconds,
  renderObservedSessionFleetRadar,
  renderObservedSessionRadar,
};
import { ALL_HOSTS_RADAR_DEFAULT_LIMIT } from "../../lib/core/mesh/session-brief.ts";
import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { INTERPRET_HELP, INTERPRET_USAGE, writeFacts, type Interpreter } from "../interpret.ts";
import { parseRadarCommandOptions } from "../options.ts";
import {
  readObservedSessionFleetRadar,
  readObservedSessionRadar,
  type ReadObservedSessionFleetRadarOptions,
  type ReadObservedSessionRadarOptions,
} from "../../lib/core/runtime-read.ts";

export const RADAR_HELP = `scout radar — live read-only fleet brief of observed sessions

Usage:
  scout radar [--on <machine> | --all-hosts] [--project <path-or-name>] [--query <text>] [--model <name>] [--active] [--since <dur> | --all] [--limit <n>] [--json] ${INTERPRET_USAGE}

Options:
  --on <machine>      Read another machine in this mesh (aliases: --host, --machine)
  --all-hosts         Read every visible mesh machine live in one call (short limit per machine,
                      grouped into waiting on the operator, working now, recently finished, and can't see)
  --project <value>   Filter by repository path, basename, or cross-repo touched worktree
  --query <text>      Filter and rank by topic, file path, milestone, or agent/subagent attribution
  --model <name>      Filter by recorded model substring (e.g. astra, opus, sonnet)
  --active            Include only active or blocked sessions
  --since <dur>       Recency window for idle sessions (e.g. 30m, 2h, 24h, 7d; default 2h)
  --all               Include all observed sessions without a recency cutoff
  --limit <n>         Maximum rows per machine (1-100, default 25 single-host or ${ALL_HOSTS_RADAR_DEFAULT_LIMIT} with --all-hosts)
  --json              Emit exact ObservedSessionRadar (or ObservedSessionFleetRadar) JSON

${INTERPRET_HELP}

The default view shows working/blocked sessions, live harness processes, and
sessions touched in the last 2h.

Examples:
  scout radar
  scout radar --all-hosts
  scout radar --on archie
  scout radar --since 24h
  scout radar --all --limit 50
  scout radar --active
  scout radar --project . --limit 10
  scout radar --json
  scout radar --all-hosts --interpret tlm`;

const RADAR_INTERPRET = {
  subject: "Scout radar status",
  defaultQuestion: "what is stuck, which sessions overlap, and what needs a decision from the operator?",
};

export async function runRadarCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: {
    readRadar?: (ctx: ScoutCommandContext, opts: ReadObservedSessionRadarOptions) => Promise<ObservedSessionRadar>;
    readFleetRadar?: (ctx: ScoutCommandContext, opts: ReadObservedSessionFleetRadarOptions) => Promise<ObservedSessionFleetRadar>;
    interpret?: Interpreter;
  } = {},
): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(RADAR_HELP);
    return;
  }

  const options = parseRadarCommandOptions(args, defaultScoutContextDirectory(context));
  if (options.allHosts) {
    const fleet = await (deps.readFleetRadar ?? readObservedSessionFleetRadar)(context, {
      project: options.project,
      query: options.query,
      model: options.model,
      activeOnly: options.activeOnly,
      all: options.all,
      maxAgeSeconds: options.maxAgeSeconds,
      limit: options.limit,
    });
    await writeFacts(context, {
      ...RADAR_INTERPRET,
      facts: fleet,
      render: renderObservedSessionFleetRadar,
      json: options.json,
      options,
      interpreter: deps.interpret,
    });
    return;
  }

  const radar = await (deps.readRadar ?? readObservedSessionRadar)(context, {
    on: options.on,
    project: options.project,
    query: options.query,
    model: options.model,
    activeOnly: options.activeOnly,
    all: options.all,
    maxAgeSeconds: options.maxAgeSeconds,
    limit: options.limit,
  });

  await writeFacts(context, {
    ...RADAR_INTERPRET,
    facts: radar,
    render: renderObservedSessionRadar,
    json: options.json,
    options,
    interpreter: deps.interpret,
  });
}
