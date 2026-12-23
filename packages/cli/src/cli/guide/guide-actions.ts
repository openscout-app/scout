import { homedir } from "node:os";
import { basename } from "node:path";
import { loadResolvedRelayAgents } from "@openscout/runtime/setup";

import { loadScoutMeshOverview, renderMeshFix } from "../../lib/core/mesh/overview.ts";
import { describePartialRadarSources } from "../../lib/core/mesh/session-brief.ts";
import { stripTerminalControls } from "../../lib/ui/terminal/plain.ts";
import { runAskWithOptions } from "../commands/ask.ts";
import { readOpenDecisions } from "../commands/decision.ts";
import { readQuarantine } from "../commands/quarantine.ts";
import { formatCompactAgeSeconds } from "../commands/radar.ts";
import { sendFeedback } from "../commands/report.ts";
import { facetValue, queryLocalSessionHistory } from "../commands/search.ts";
import { readScoutSkills } from "../commands/skills.ts";
import { parseStatusCommandOptions, readWorkStatuses } from "../commands/status.ts";
import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { readGuideSignIns } from "./guide-auth.ts";
import type { GuideIO } from "./guide-commands.ts";
import { line, t, type Line, type Tone } from "./guide-frame.ts";
import { parseAskCommandOptions, parseRadarCommandOptions } from "../options.ts";
import { readObservedSessionRadar } from "../../lib/core/runtime-read.ts";

const MAX_ROWS = 8;
const width = Bun.stringWidth;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const clean = (s: string) => stripTerminalControls(s).replace(/\s+/g, " ").trim();
function clip(s: string, n: number): string {
  const text = clean(s);
  if (width(text) <= n) return text;
  let used = 0;
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    used += width(segment);
    if (used >= n) break;
    out += segment;
  }
  return out + "…";
}
function cell(s: string, n: number): string {
  const text = clip(s, n - 2);
  return text + " ".repeat(n - width(text));
}
const summary = (s: string, tone: Tone = "bone") => line(s.startsWith("  ") ? "  " + clip(s, 76) : clip(s, 78), tone);
const home = (path: string) => path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const more = (n: number): Line[] => n > 0 ? [line(`+${n} more`, "ash")] : [];
const unknown = (what: string, command: string) => [
  line(`${what} could not be read; state is unknown.`, "signal"),
  line(`Check: ${command}`, "ash"),
];
const attempt = <T>(read: () => T | Promise<T>) => Promise.resolve().then(read).catch(() => null);
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

async function readProjects(context: ScoutCommandContext) {
  const { projectInventory, projectErrors } = await loadResolvedRelayAgents({
    currentDirectory: defaultScoutContextDirectory(context), readOnly: true,
  });
  return { projectInventory, projectErrors };
}

const readActive = (context: ScoutCommandContext) =>
  readObservedSessionRadar(context, parseRadarCommandOptions(["--active"], defaultScoutContextDirectory(context)));
const readBlocked = () => readWorkStatuses(parseStatusCommandOptions(["--all", "--blocked"]));
const readFailed = () => readWorkStatuses(parseStatusCommandOptions(["--all", "--failed"]));

export type GuideActionDependencies = {
  auth?: typeof readGuideSignIns;
  projects?: typeof readProjects;
  hosts?: typeof loadScoutMeshOverview;
  radar?: typeof readActive;
  decisions?: typeof readOpenDecisions;
  blocked?: typeof readBlocked;
  failed?: typeof readFailed;
  quarantine?: typeof readQuarantine;
  search?: typeof queryLocalSessionHistory;
  skills?: typeof readScoutSkills;
  ask?: typeof runAskWithOptions;
  feedback?: typeof sendFeedback;
};

export async function guideAuth(io: GuideIO): Promise<Line[]> {
  const checks = await attempt(() => (io.deps.auth ?? readGuideSignIns)(io.context));
  const out: Line[] = [];
  for (const id of ["claude", "codex", "opencode"]) {
    const row = checks?.find(r => r.harness === id);
    const label = row?.state === "signed-in" ? "signed in"
      : row?.state === "signed-out" ? "not signed in" : "sign-in not checked";
    out.push([t(cell(id, 13)), t(label, row?.state === "signed-in" ? "ok" : "signal"),
      ...(row?.detail ? [t(` · ${clip(row.detail, 39)}`, "smoke")] : []),
      ...(row?.next ? [t(` · ${row.next}`, "ash")] : [])]);
  }
  for (const row of checks ?? []) {
    if (!["claude", "codex", "opencode"].includes(row.harness)) {
      out.push([t(cell(row.harness, 13)), t("installed; sign-in not checked", "ash")]);
    }
  }
  return [...out, [], line("Scout prints sign-in state, not account names or credentials.", "ash")];
}

export async function guideProjects(io: GuideIO): Promise<Line[]> {
  const read = await attempt(() => (io.deps.projects ?? readProjects)(io.context));
  if (!read) return unknown("Project inventory", "scout doctor --detail");
  const { projectInventory: projects, projectErrors: errors } = read;
  const scratch = projects.filter(project => /(?:^|\/)(?:scratchpad|artifacts)(?:\/|$)/.test(project.projectRoot)
    || /^(?:\/private)?\/(?:var\/)?tmp\//.test(project.projectRoot));
  const normal = projects.filter(project => !scratch.includes(project));
  const out: Line[] = [line(projects.length ? `${plural(projects.length, "project")} found.` : "No projects discovered.")];
  if (normal.length) out.push(summary(normal.slice(0, 5).map(p => clip(p.projectName, 12)).join(" · ")), ...more(normal.length - 5));
  if (scratch.length) out.push(line(`${scratch.length} ${scratch.length === 1 ? "looks" : "look"} like scratch, not projects:`, "signal"),
    ...scratch.slice(0, 3).map(p => summary(`  ${home(p.projectRoot)}`, "smoke")), ...more(scratch.length - 3));
  if (errors.length) out.push(line(`${errors.length} skipped. Check: scout doctor --detail`, "signal"));
  out.push([], line(projects.length ? "Start work with scout ask --project <path>." : "Check discovery with scout doctor --detail.", "ash"));
  return out;
}

export async function guideHosts(io: GuideIO): Promise<Line[]> {
  const overview = await attempt(() => (io.deps.hosts ?? loadScoutMeshOverview)());
  if (!overview?.machines.length) return unknown("Host reachability", "scout mesh doctor");
  const { machines } = overview;
  const out: Line[] = [];
  for (const m of machines) {
    if (m.reach === "no_answer") {
      out.push([t(cell(m.host, 18)), t(cell(m.fixOn ? "can't read" : "no answer", 14), m.fixOn ? "signal" : "fault"), t(clip(m.error.replace(/^peer https?:\/\/\S+\s+/, ""), 46), "smoke")],
        summary(`  Fix: ${renderMeshFix(m)}`, "ash"));
      continue;
    }
    const label = m.local ? "this host" : "reachable";
    const projects = m.projects ? `${m.projects.total} projects` : "projects unknown";
    out.push([t(cell(m.host, 18)), t(cell(label, 14), "ok"), t(`${m.activity.liveSessions} live sessions · ${projects}`, "smoke")]);
    if (m.ask?.status === "blocked") out.push(summary(`  Can't ask: ${m.ask.cause}`, "signal"), summary(`  Fix: ${renderMeshFix(m.ask)}`, "ash"));
    if (m.ask?.status === "untested") out.push(summary(`  Ask access not checked: ${m.ask.cause}`, "ash"));
  }
  return [...out, [], line(`${machines.filter(m => m.reach === "answering").length} of ${machines.length} hosts reachable.`, "ash")];
}

export async function guideNow(io: GuideIO): Promise<Line[]> {
  const radar = await attempt(() => (io.deps.radar ?? readActive)(io.context));
  if (!radar || !["available", "partial"].includes(radar.availability)) return unknown("Live sessions", "scout radar --active");
  const out: Line[] = [line(radar.totalMatched
    ? `${radar.totalMatched} active or blocked sessions on this host.`
    : radar.availability === "available" ? "No active or blocked sessions observed." : "No active or blocked sessions in the sources read.")];
  for (const row of radar.sessions.slice(0, MAX_ROWS)) {
    const waiting = row.hasBlocker || row.activity.state === "waiting_for_approval";
    const age = formatCompactAgeSeconds(row.activity.ageSeconds) ?? "age unknown";
    const marker = waiting ? "wait " : row.activity.state === "working" ? "work " : " ?   ";
    const title = cell(row.headline ?? row.goal ?? row.title ?? "No headline recorded", 46);
    out.push([t(marker, waiting ? "signal" : "ember"), t(cell(row.identity.harness, 14), "smoke"), t(title), t(age, "ash")]);
  }
  out.push(...more(radar.totalMatched - Math.min(radar.sessions.length, MAX_ROWS)));
  if (radar.availability === "partial") {
    // A source the runtime scanned that turned up no recent transcript is "unknown": quiet, not broken.
    const sources = radar.sources ?? [];
    const quiet = sources.filter(source => source.availability === "unknown" && source.processes === "available").map(source => source.harness);
    const unread = sources.filter(source => source.availability !== "available" && !quiet.includes(source.harness)).map(source => source.harness);
    if (unread.length) out.push(...preview(`Could not read ${unread.join(", ")}; their sessions may be missing.`, "signal"));
    if (quiet.length) out.push(...preview(`Nothing recent from ${quiet.join(", ")}.`, "ash"));
    if (!sources.length) {
      const missing = describePartialRadarSources(radar);
      out.push(line("Live state incomplete.", "signal"));
      if (missing.length) out.push(...preview("Not seen: " + missing.join(", "), "ash"));
    }
  }
  return out;
}

export async function guideWaiting(io: GuideIO): Promise<Line[]> {
  const [cards, blocked] = await Promise.all([
    attempt(() => (io.deps.decisions ?? readOpenDecisions)(io.context.env)),
    attempt(io.deps.blocked ?? readBlocked),
  ]);
  const decisions = cards?.decisions;
  const reviews = blocked?.filter(row => row.state === "review");
  const questions = blocked?.filter(row => row.kind === "operator_question"
    && !decisions?.some(card => card.messageId === row.id || card.id === `operator-question:${row.id}`));
  const out: Line[] = [];
  if (decisions) {
    out.push(line(decisions.length ? `${plural(decisions.length, "open decision")}.` : "No open decisions.", decisions.length ? "signal" : "ash"));
    for (const card of decisions.slice(0, 4)) {
      const date = Number.isFinite(card.createdAt) ? new Date(card.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "date unknown";
      out.push([t("  "), t(cell(card.card?.question ?? card.plain.question, 58)), t(date, "ash")]);
    }
    out.push(...more(decisions.length - 4));
    if (decisions.length) out.push(line("Get IDs with scout decision list; inspect with scout decision show <id>.", "ash"));
  } else out.push(...unknown("Decisions", "scout decision list"));
  if (reviews && questions) {
    out.push([], line(reviews.length ? `${reviews.length} work items in review.` : "No work items in review.", reviews.length ? "signal" : "ash"));
    for (const row of reviews.slice(0, 4)) out.push(summary(`  Review: ${row.summary}`));
    out.push(...more(reviews.length - 4));
    if (questions.length) {
      out.push(line(`${questions.length} pending operator questions${decisions ? " outside the list above" : ""}:`, "signal"));
      for (const row of questions.slice(0, 4)) out.push(summary(`  ${row.summary}`));
      out.push(...more(questions.length - 4));
    }
  } else out.push([], ...unknown("Blocked work", "scout status --all --blocked"));
  return out;
}

export async function guideFailed(io: GuideIO): Promise<Line[]> {
  const [failed, quarantine] = await Promise.all([
    attempt(io.deps.failed ?? readFailed),
    attempt(() => (io.deps.quarantine ?? readQuarantine)(io.context)),
  ]);
  const out: Line[] = failed ? [line(failed.length ? `${plural(failed.length, "run")} failed and stopped.` : "No failed runs in this snapshot.", failed.length ? "fault" : "ash")]
    : unknown("Failed runs", "scout status --all --failed");
  if (failed?.length) {
    for (const row of failed.slice(0, 4)) out.push(summary(`  ${row.summary}`), summary(`  ${row.reason ?? "no reason recorded"}`, "smoke"));
    out.push(...more(failed.length - 4), line("Retry one in a fresh session: scout work-retry <workId>", "ash"));
  }
  out.push([]);
  if (!quarantine) return [...out, ...unknown("Quarantine", "scout quarantine")];
  const count = quarantine.status.openCount;
  if (typeof count !== "number") return [...out, ...unknown("Quarantine count", "scout quarantine")];
  out.push(line(count ? `${count} open quarantine records.` : "No open quarantine records.", count ? "signal" : "ash"));
  const examples = [...new Set(quarantine.records.map(record => `${record.kind}: ${record.reason}`))];
  for (const sample of examples.slice(0, 3)) out.push(summary(`  ${sample}`, "smoke"));
  if (count) out.push(line("The runtime kept these records. Inspect them with scout quarantine.", "ash"));
  return out;
}

export async function guideSearch(io: GuideIO): Promise<Line[]> {
  if (!io.args) return [line("Use /search <words> to look for past work.", "signal")];
  // The CLI treats a leading hyphen as an option, not a query.
  if (io.args.startsWith("-")) return [line("Search words cannot begin with a hyphen.", "signal")];
  io.setCli?.(`scout search query ${quote(io.args)}`);
  const result = await attempt(() => (io.deps.search ?? queryLocalSessionHistory)(io.args));
  if (!result) return unknown("Session history", "scout search status");
  const { coverage, hits } = result;
  if (coverage.kind !== "warmed" && coverage.kind !== "bounded") {
    return [line("Search not run: the session index does not cover this query.", "signal"),
      ...preview(coverage.suggestion, "ash")];
  }
  const out: Line[] = [line(hits.length
    ? `${hits.length} matching excerpts${"next" in result && result.next ? " on this page" : ""} in retained history.`
    : "No matches in retained history.")];
  if (coverage.kind === "bounded") out.push(...preview(coverage.suggestion, "ash"));
  if (coverage.kind === "warmed" && coverage.stale) out.push(line("Index is stale. To refresh: scout search index --source sessions", "signal"));
  for (const hit of hits.slice(0, 5)) {
    out.push([t(cell(facetValue(hit.facets, "harness") ?? "unknown", 14), "smoke"), t(clip(hit.title, 64))],
      summary(`  ${hit.snippet}`, "ash"));
  }
  out.push(...more(hits.length - 5));
  return out;
}

export async function guideSkills(io: GuideIO): Promise<Line[]> {
  const result = await attempt(() => (io.deps.skills ?? readScoutSkills)(io.context));
  if (!Array.isArray(result?.skills)) return unknown("Saved procedures", "scout skills");
  if (!result.skills.length) return [line("No Scout skills registered."), line("Add one with scout skills add <path>.", "ash")];
  return [
    ...result.skills.slice(0, MAX_ROWS).map(s => [t(cell(s.name, 20), "ember"), t(clip(s.description || "No description", 58))]),
    ...more(result.skills.length - MAX_ROWS),
    [],
    line('Run one with scout run <skill> "brief".', "ash"),
  ];
}

/** Fold preview text rather than hiding any part of the message being confirmed. */
function preview(text: string, tone: Tone = "bone"): Line[] {
  return stripTerminalControls(text).split("\n").flatMap(row => {
    const out: Line[] = [];
    let buffer = "";
    let columns = 0;
    for (const { segment } of graphemes.segment(row)) {
      const size = width(segment);
      if (columns + size > 76) {
        out.push(line(`  ${buffer}`, tone));
        buffer = "";
        columns = 0;
      }
      buffer += segment;
      columns += size;
    }
    out.push(buffer ? line(`  ${buffer}`, tone) : []);
    return out;
  });
}

export async function guideAsk(io: GuideIO): Promise<Line[]> {
  let task = io.args;
  if (!task) return [line("Use /ask <task> to hand work to an agent.", "signal")];
  const cwd = defaultScoutContextDirectory(io.context);
  const args = ["--project", ".", "--session", "new", "--"];
  for (;;) {
    if (!task.trim()) return [line("No task. Nothing sent.", "ash")];
    const options = parseAskCommandOptions([...args, task], cwd);
    io.print([summary(`→ Default harness · ${basename(cwd)} · new session`, "ember"), ...preview(task), [],
      line("enter send · e edit · esc cancel", "ash")]);
    for (;;) {
      const key = await io.key();
      if (key === "escape" || key === "ctrl-c") return [line("Cancelled. No ask sent.", "ash")];
      if (key === "e") {
        const edited = await io.read("Replace task:");
        if (edited == null) return [line("Cancelled. No ask sent.", "ash")];
        task = edited.trim();
        break;
      }
      if (key !== "enter") continue;
      io.setCli?.(`scout ask --project . --session new -- ${quote(task)}`);
      const out: Line[] = [];
      const write = (text: string) => { out.push(...preview(text.replace(/\bbroker\b/gi, "runtime"))); };
      try {
        await (io.deps.ask ?? runAskWithOptions)({
          ...io.context, stderr: text => { if (text.startsWith("request ")) write(text); },
          output: { mode: "plain", writeText: write, writeValue: (value, render) => write(render(value)) },
        }, options);
      } catch (error) {
        out.push(...preview(`Ask not confirmed: ${String(error).replace(/\bbroker\b/gi, "runtime")}`, "fault"));
      }
      return out;
    }
  }
}

export async function guideFeedback(io: GuideIO): Promise<Line[]> {
  if (!io.args) return [line("Use /feedback <note> to tell us what broke.", "signal")];
  const attachment = io.last ? `${io.last.input}\n${io.last.text}` : "";
  const message = attachment ? `${io.args}\n\nGuide answer:\n${attachment}` : io.args;
  if (message.length > 8000) return [line("This note and answer exceed the feedback limit. Nothing sent.", "signal"),
    line("Send a shorter excerpt with scout feedback --file <path>.", "ash")];
  let diagnostics = false;
  for (;;) {
    io.print([
      line(attachment ? "Your note and the previous answer:" : "Your note (no previous answer):", "ash"),
      ...preview(message), [],
      line(diagnostics ? "Also includes Scout diagnostic data and sender details." : "No diagnostics or sender details.", diagnostics ? "signal" : "ash"),
      line(`enter send · d ${diagnostics ? "remove" : "add"} diagnostics · esc cancel`, "ash"),
    ]);
    for (;;) {
      const key = await io.key();
      if (key === "escape" || key === "ctrl-c") return [line("Cancelled. No feedback sent.", "ash")];
      if (key === "d") { diagnostics = !diagnostics; break; }
      if (key !== "enter") continue;
      io.setCli?.(diagnostics ? "scout feedback - --diagnostics" : "scout feedback - --note-only");
      const result = await (io.deps.feedback ?? sendFeedback)(io.context, { message, diagnostics, noteOnly: true });
      return result.status === "uploaded"
        ? [line("Thanks, it's with the Scout team. A copy stays on this host.", "ok")]
        : [line("Saved on this host, but not sent.", "signal"), ...preview(result.localPath, "ash")];
    }
  }
}
