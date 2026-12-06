/**
 * The guide's slash commands: one registry, grouped by the question each
 * answers. A command reads what Scout already knows and returns toned lines;
 * the frame (`guide-frame.ts`) prints them and ends with the command's plain
 * CLI line, so the guide teaches the command underneath.
 *
 * Rules every command keeps:
 * - Read through the same code the CLI command uses. Never a second copy.
 * - Unknown is said, never shown as zero or as fine.
 * - Fit 80 columns. Name the next command when something needs a fix.
 * - Commands that act (/ask, /feedback) show what they will do and wait for
 *   a key before they do it.
 */

import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { ONE_SHOT_DEFAULT_MODELS, type OneShotHarness } from "@openscout/runtime/harnesses";
import type { ProviderQuotaRead } from "@openscout/protocol";

import type { ScoutCommandContext } from "./context.ts";
import { buildProviderUsageReport, type ProviderUsageReport } from "./commands/providers.ts";
import {
  guideAsk, guideAuth, guideFailed, guideFeedback, guideHosts, guideNow, guideProjects,
  guideSearch, guideSkills, guideWaiting, type GuideActionDependencies,
} from "./guide-actions.ts";
import { line, lines, plain, renderCommandList, t, type GuideGroup, type Line } from "./guide-frame.ts";

/** What a command gets: the host, its arguments, the last answer, and the keyboard. */
export type GuideIO = {
  context: ScoutCommandContext;
  runtime: "up" | "down";
  /** Everything after the command name, trimmed. `/search pairing` → "pairing". */
  args: string;
  /** The answer on screen before this command, so /feedback can say what it is about. */
  last: { input: string; text: string } | null;
  deps: GuideCommandDependencies;
  /** Update the CLI line when the command knows its actual arguments. */
  setCli?(command: string): void;
  /** Print lines now, before the command returns: a preview before a confirm. */
  print(out: Line[]): void;
  /** One key, no echo: "enter", "escape", "ctrl-c" or the character. */
  key(): Promise<string>;
  /** One line of input, with a prompt. Null when cancelled. */
  read(prompt: string): Promise<string | null>;
};

export type GuideCommand = {
  id: string;
  aliases?: string[];
  group: GuideGroup;
  /** Shown in the `/` list. Lower case, no full stop. */
  summary: string;
  /** How it is typed when it takes words: "/search <words>". */
  usage?: string;
  /** The plain CLI it stands for, printed after the answer. */
  cli: string;
  /** What the spinner says while it reads. Commands that ask for keys print their own. */
  reading?: string;
  run(io: GuideIO): Promise<Line[]>;
};

/** Seams for tests, and for reads that need the runtime. */
export type GuideCommandDependencies = GuideActionDependencies & {
  harnesses?: () => Promise<GuideHarness[]>;
  quota?: () => Promise<ProviderUsageReport>;
  harnessOrder?: () => Promise<OneShotHarness[]>;
};

/* ---------- /models ---------- */

export type GuideHarness = { id: string; state: string; models: string[]; efforts: string[] };

/** One line a harness: is it ready, and which models Scout can pick for it. */
export function guideModelsLines(harnesses: GuideHarness[], guideOrder: OneShotHarness[]): Line[] {
  if (!harnesses.length) return lines("Scout found no harnesses here. Install Claude Code or Codex, then run scout again.", "signal");
  const width = Math.max(...harnesses.map(h => h.id.length)) + 2;
  const out: Line[] = [line("Harnesses Scout can start, and the models it can pick for each:", "ash"), []];
  for (const h of harnesses) {
    const room = 78 - width - 12;
    let models = h.models.length ? "" : "default model only";
    for (const [index, model] of h.models.entries()) {
      const rest = h.models.length - index - 1;
      const next = `${models ? `${models} · ` : ""}${model}`;
      if (next.length + (rest ? ` · +${rest} more`.length : 0) > room) { models += ` · +${h.models.length - index} more`; break; }
      models = next;
    }
    const ready = h.state === "ready";
    out.push([
      t(h.id.padEnd(width)),
      t(ready ? h.state.padEnd(12) : h.state, ready ? "ok" : h.state === "missing" ? "fault" : "ash"),
      ...(ready ? [t(models, h.models.length ? "smoke" : "ash")] : []),
    ]);
  }
  const order = guideOrder.length ? guideOrder : (["claude", "codex"] as OneShotHarness[]);
  const answer: Line = [t("The guide answers with ")];
  order.forEach((h, i) => answer.push(...(i ? [t(", then ")] : []), t(`${h} · ${ONE_SHOT_DEFAULT_MODELS[h]}`, "ember")));
  out.push([], [...answer, t(".")]);
  return out;
}

export const renderGuideModels = (harnesses: GuideHarness[], order: OneShotHarness[]): string => plain(guideModelsLines(harnesses, order));

async function defaultHarnesses(context: ScoutCommandContext): Promise<GuideHarness[]> {
  const { loadScoutRuntimesReport } = await import("../lib/core/setup/runtimes.ts");
  const report = await loadScoutRuntimesReport(context.cwd, context.env);
  const caps = report.runtimeCapabilities;
  return caps.harnesses.map(h => ({
    id: h.id,
    state: h.state ?? "unknown",
    models: caps.models.filter(m => m.harnesses.includes(h.id)).map(m => m.id),
    efforts: caps.efforts.filter(e => e.harnesses.includes(h.id)).map(e => e.id),
  }));
}

/* ---------- /quota ---------- */

/** What each plan has left, from what the runtime has observed. Unknown is said, never shown as zero. */
export function guideQuotaLines(report: ProviderUsageReport): Line[] {
  if (report.availability === "unknown" || !report.providers.length) {
    return [
      line("Scout has no quota readings yet.", "signal"),
      [],
      ...lines([
        "Unknown is not zero: Scout learns quota only when a Claude or Codex",
        "session reports it, and it never polls your accounts. Until then the",
        "guide tries Claude first, then Codex.",
      ].join("\n")),
    ];
  }
  const out: Line[] = [];
  if (report.availability === "stale") out.push(line("These readings are over an hour old; treat them as history.", "signal"), []);
  for (const pool of report.providers) {
    out.push([t(pool.label), ...(pool.plan ? [t(` · ${pool.plan}`, "ash")] : [])]);
    for (const w of pool.windows) {
      const used = Math.round(w.usedPercent);
      out.push([
        t(`  ${w.label.padEnd(10)}`, "smoke"),
        t(`${String(used).padStart(3)}% used`, used >= 90 ? "fault" : used >= 70 ? "signal" : "bone"),
        t(`   resets ${w.resetIn || w.resetAtLocal}   ${w.freshness.label}`, "ash"),
      ]);
    }
  }
  return out;
}

export const renderGuideQuota = (report: ProviderUsageReport): string => plain(guideQuotaLines(report));

async function defaultQuota(context: ScoutCommandContext): Promise<ProviderUsageReport> {
  const read = await requestScoutBrokerJson<ProviderQuotaRead>(
    context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(),
    "/v1/provider-quotas?limit=200",
    { socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined, signal: AbortSignal.timeout(5_000) },
  );
  return buildProviderUsageReport(read);
}

/* ---------- the registry ---------- */

export const GUIDE_COMMANDS: GuideCommand[] = [
  {
    id: "models", group: "sees", summary: "what Scout can run", cli: "scout runtimes · scout hooks",
    reading: "reading your harnesses…",
    run: async io => guideModelsLines(
      await (io.deps.harnesses ?? (() => defaultHarnesses(io.context)))(),
      await (io.deps.harnessOrder ?? (async () => []))(),
    ),
  },
  {
    id: "quota", group: "sees", summary: "what your plans have left", cli: "scout providers usage",
    reading: "reading your quota…",
    run: async io => {
      if (io.runtime === "down" && !io.deps.quota) return lines("Quota comes from the runtime, and it isn't answering.", "signal");
      return guideQuotaLines(await (io.deps.quota ?? (() => defaultQuota(io.context)))());
    },
  },
  {
    id: "auth", group: "sees", summary: "who you're signed in as", reading: "checking sign-ins…",
    cli: "claude auth status · codex login status · opencode auth list",
    run: guideAuth,
  },
  {
    id: "projects", group: "sees", summary: "which repos Scout found", cli: "scout doctor --detail", reading: "reading projects…",
    run: guideProjects,
  },
  {
    id: "hosts", group: "sees", summary: "your machines", cli: "scout hosts", reading: "reading hosts…",
    run: guideHosts,
  },
  {
    id: "now", group: "now", summary: "what's running", cli: "scout radar --active", reading: "reading agents…",
    run: guideNow,
  },
  {
    id: "waiting", group: "now", summary: "what's waiting on you", cli: "scout decision list · scout status --all --blocked",
    reading: "reading decisions…",
    run: guideWaiting,
  },
  {
    id: "failed", group: "now", summary: "what broke", cli: "scout status --all --failed · scout quarantine", reading: "reading failures…",
    run: guideFailed,
  },
  {
    id: "ask", group: "does", summary: "hand work to an agent", usage: "/ask <task>", cli: 'scout ask --project . --session new -- "<task>"',
    run: guideAsk,
  },
  {
    id: "search", group: "does", summary: "find past work", usage: "/search <words>", cli: 'scout search query "<words>"',
    reading: "searching…",
    run: guideSearch,
  },
  {
    id: "skills", group: "does", summary: "saved procedures", cli: "scout skills", reading: "reading skills…",
    run: guideSkills,
  },
  {
    id: "feedback", aliases: ["f"], group: "does", summary: "tell us what broke", usage: "/feedback <note>",
    cli: 'scout feedback - [--note-only | --diagnostics] [--local-only]',
    run: guideFeedback,
  },
];

export function findGuideCommand(name: string, commands: GuideCommand[] = GUIDE_COMMANDS): GuideCommand | undefined {
  const key = name.toLowerCase();
  return commands.find(c => c.id === key || c.aliases?.includes(key));
}

/** The closest command to a mistyped name, by prefix. */
export function suggestGuideCommand(name: string, commands: GuideCommand[] = GUIDE_COMMANDS): GuideCommand | undefined {
  const key = name.toLowerCase();
  return commands.find(c => c.id.startsWith(key)) ?? commands.find(c => key.startsWith(c.id));
}

export const guideCommandList = (commands: GuideCommand[] = GUIDE_COMMANDS) => renderCommandList(commands);
