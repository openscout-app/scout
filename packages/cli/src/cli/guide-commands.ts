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
import { buildProviderUsageReport, readProviderUsage, type ProviderUsageReport } from "./commands/providers.ts";
import {
  guideAsk, guideAuth, guideFailed, guideFeedback, guideHosts, guideNow, guideProjects,
  guideSearch, guideSkills, guideWaiting, type GuideActionDependencies,
} from "./guide-actions.ts";
import { line, lines, plain, renderCommandList, t, type GuideGroup, type Line } from "./guide-frame.ts";
import {
  guideChoiceLabel, isGuideHarness, resolveGuideModel, saveGuideChoice,
  type GuideAgent, type GuideAgentChoice, type GuideCatalog,
} from "./guide-agent.ts";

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
  /** The agent that answers questions, for /model and /effort. */
  agent?: GuideAgent;
  /**
   * Load the last conversation into this one and show it: what `/resume` runs.
   * Returns "3 questions from 2 hours ago", or null when there is none.
   */
  resume?(): string | null;
  /** Pick one row with the arrow keys; null when cancelled. Only the full-screen guide has it. */
  choose?(title: string, rows: GuideChoice[], initial?: number): Promise<number | null>;
};

/** One row of a picker: the label, a note beside it, the group it sits under, and whether it is the current pick. */
export type GuideChoice = { label: string; hint?: string; group?: string; current?: boolean };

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
  saveChoice?: (choice: GuideAgentChoice) => void;
};

/* ---------- /models ---------- */

export type GuideHarness = { id: string; state: string; models: string[]; efforts: string[] };

/** One line a harness: is it ready, and which models Scout can pick for it. */
export function guideModelsLines(harnesses: GuideHarness[], guideOrder: OneShotHarness[], current?: GuideAgentChoice): Line[] {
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
  if (current) {
    out.push([], [t("The guide answers with "), t(guideChoiceLabel(current), "ember"), t(".")],
      line("Change it with /model <name> and /effort <level>.", "ash"));
    return out;
  }
  const order = guideOrder.length ? guideOrder : (["claude", "codex"] as OneShotHarness[]);
  const answer: Line = [t("The guide answers with ")];
  order.forEach((h, i) => answer.push(...(i ? [t(", then ")] : []), t(`${h} · ${ONE_SHOT_DEFAULT_MODELS[h]}`, "ember")));
  out.push([], [...answer, t(".")]);
  return out;
}

export const renderGuideModels = (harnesses: GuideHarness[], order: OneShotHarness[]): string => plain(guideModelsLines(harnesses, order));

export async function loadGuideHarnesses(context: ScoutCommandContext): Promise<GuideHarness[]> {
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

/* ---------- /model and /effort ---------- */

export function guideCatalog(harnesses: GuideHarness[]): GuideCatalog {
  const catalog: GuideCatalog = {};
  for (const h of harnesses) if (isGuideHarness(h.id)) catalog[h.id] = { models: h.models, efforts: h.efforts };
  return catalog;
}

function pick(io: GuideIO, next: GuideAgentChoice, note?: string): Line[] {
  const before = io.agent!.get();
  io.agent!.set(next);
  (io.deps.saveChoice ?? saveGuideChoice)(next);
  io.setCli?.(["scout", `--model ${next.model}`, ...(next.effort ? [`--effort ${next.effort}`] : [])].join(" "));
  const out: Line[] = [[t("Next answers come from "), t(guideChoiceLabel(next), "ember"), t(".")]];
  if (note) out.push(line(note, "ash"));
  if (before.harness !== next.harness) out.push(line("A new session starts; your recent questions go with it.", "ash"));
  return out;
}

/** `/model` lists; `/model opus`, `/model codex` or `/model codex sol` switches. */
export async function guideModel(io: GuideIO): Promise<Line[]> {
  const harnesses = await (io.deps.harnesses ?? (() => loadGuideHarnesses(io.context)))();
  if (!io.agent) return guideModelsLines(harnesses, await (io.deps.harnessOrder ?? (async () => []))());
  const words = io.args.split(/\s+/).filter(Boolean);
  const current = io.agent.get();
  const catalog = guideCatalog(harnesses);
  if (!words.length && io.choose) return chooseModel(io, harnesses, catalog, current);
  if (!words.length) return guideModelsLines(harnesses, [], current);
  const named = isGuideHarness(words[0]) ? words[0] : undefined;
  const name = (named ? words.slice(1) : words).join(" ");
  const harness = named ?? current.harness;
  const found = name
    ? resolveGuideModel(name, harness, named ? { [harness]: catalog[harness] } : catalog)
    : { harness, model: ONE_SHOT_DEFAULT_MODELS[harness] };
  if (!found) {
    return [line(`No ${named ?? "Claude or Codex"} model Scout knows matches "${name}".`, "signal"), [],
      line("Use /model to see the models for each harness.", "ash")];
  }
  const keepEffort = current.effort && catalog[found.harness]?.efforts.includes(current.effort);
  const dropped = current.effort && !keepEffort ? `Effort ${current.effort} isn't a ${found.harness} level, so it goes back to the default.` : undefined;
  return pick(io, { ...found, ...(keepEffort ? { effort: current.effort } : {}) }, dropped);
}

/** The picker rows for a harness's effort levels: its default first, then each level. */
function effortRows(choice: GuideAgentChoice, levels: string[], current: GuideAgentChoice): { rows: GuideChoice[]; initial: number } {
  const same = choice.harness === current.harness;
  const rows: GuideChoice[] = [
    { label: "default", hint: `${choice.harness} decides`, current: same && !current.effort },
    ...levels.map(level => ({ label: level, current: same && current.effort === level })),
  ];
  return { rows, initial: Math.max(0, rows.findIndex(row => row.current)) };
}

/** `/model` with no name in the full-screen guide: pick a model, then its effort. Esc at either step changes nothing. */
async function chooseModel(io: GuideIO, harnesses: GuideHarness[], catalog: GuideCatalog, current: GuideAgentChoice): Promise<Line[]> {
  const kept = (): Line[] => [[t("Still answering with "), t(guideChoiceLabel(current), "ember"), t(".")]];
  const options: Array<{ harness: OneShotHarness; model: string }> = [];
  for (const h of harnesses) {
    if (!isGuideHarness(h.id) || h.state !== "ready") continue;
    const models = h.models.length ? h.models : [ONE_SHOT_DEFAULT_MODELS[h.id]];
    // A model picked by alias (sonnet) is not in the list; keep it where it can be seen.
    if (h.id === current.harness && !models.includes(current.model)) options.push({ harness: h.id, model: current.model });
    for (const model of models) options.push({ harness: h.id, model });
  }
  if (!options.length) return lines("Neither Claude Code nor Codex is ready here. Use /models to see why.", "signal");
  const rows = options.map(o => ({
    label: o.model, group: o.harness,
    current: o.harness === current.harness && o.model === current.model,
  }));
  const index = await io.choose!("Model", rows, Math.max(0, rows.findIndex(row => row.current)));
  if (index === null) return kept();
  const chosen = options[index]!;
  const levels = catalog[chosen.harness]?.efforts ?? [];
  let effort: string | undefined;
  if (levels.length) {
    const { rows: levelRows, initial } = effortRows({ ...chosen }, levels, current);
    const level = await io.choose!(`Effort for ${chosen.model}`, levelRows, initial);
    if (level === null) return kept();
    effort = level === 0 ? undefined : levels[level - 1];
  }
  return pick(io, { ...chosen, ...(effort ? { effort } : {}) });
}

/** `/effort` lists the levels; `/effort high` sets one; `/effort default` clears it. */
export async function guideEffort(io: GuideIO): Promise<Line[]> {
  if (!io.agent) return lines("The guide picks its own effort here.", "signal");
  const current = io.agent.get();
  const harnesses = await (io.deps.harnesses ?? (() => loadGuideHarnesses(io.context)))();
  const levels = guideCatalog(harnesses)[current.harness]?.efforts ?? [];
  const wanted = io.args.trim().toLowerCase();
  if (!wanted && io.choose && levels.length) {
    const { rows, initial } = effortRows(current, levels, current);
    const level = await io.choose(`Effort for ${current.model}`, rows, initial);
    if (level === null) return [[t("Effort stays "), t(current.effort ?? "default", "ember"), t(".")]];
    if (level === 0) {
      const { effort: _drop, ...rest } = current;
      return pick(io, rest);
    }
    return pick(io, { ...current, effort: levels[level - 1]! });
  }
  if (!wanted) {
    return [
      [t("Effort is "), t(current.effort ?? `${current.harness}'s default`, "ember"), t(".")],
      ...(levels.length ? [[t(`${current.harness} takes `), t(levels.join(" · "), "smoke"), t(", or default.")] as Line] : []),
    ];
  }
  if (wanted === "default") {
    const { effort: _drop, ...rest } = current;
    return pick(io, rest);
  }
  if (levels.length && !levels.includes(wanted)) {
    return [line(`${current.harness} doesn't take effort ${wanted}.`, "signal"), [],
      [t("Levels: "), t(levels.join(" · "), "smoke"), t(", or default.")]];
  }
  return pick(io, { ...current, effort: wanted });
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
  return readProviderUsage(context);
}

/* ---------- the registry ---------- */

export const GUIDE_COMMANDS: GuideCommand[] = [
  {
    id: "models", group: "sees", summary: "what Scout can run", cli: "scout runtimes · scout hooks",
    reading: "reading your harnesses…",
    run: async io => guideModelsLines(
      await (io.deps.harnesses ?? (() => loadGuideHarnesses(io.context)))(),
      io.agent ? [] : await (io.deps.harnessOrder ?? (async () => []))(),
      io.agent?.get(),
    ),
  },
  {
    id: "model", group: "sees", summary: "pick the model that answers here", usage: "/model <name>",
    cli: "scout --model <name>", reading: "reading your harnesses…",
    run: guideModel,
  },
  {
    id: "effort", group: "sees", summary: "pick how hard it thinks", usage: "/effort <level>",
    cli: "scout --effort <level>", reading: "reading your harnesses…",
    run: guideEffort,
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
    id: "resume", group: "does", summary: "pick up your last conversation", cli: "scout --continue",
    run: async io => {
      if (!io.resume) return [line("Only the guide keeps conversations. To pick one up: scout --continue", "signal")];
      const picked = io.resume();
      return picked
        ? [[t("Picked up "), t(picked, "ember"), t(". Ask on: the answers keep the last three in mind.", "ash")]]
        : [line("Nothing to pick up yet. Ask something and it is kept for next time.", "ash")];
    },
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
