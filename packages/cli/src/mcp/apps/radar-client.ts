import { radarDeliveryLabel } from "../../lib/radar-delivery.ts";
import type { ObservedSessionDelivery } from "@openscout/protocol";
/**
 * The Radar, Session and Hosts cards (`ui://scout/radar.html`), shown by
 * `session_radar`, `session_peek` and `host_list`.
 *
 * Radar answers "who needs me, what's running" in at most five rows. Peek reads
 * one selected session in place. Everything else opens in Scout.
 */
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import {
  Card,
  ROW_CAP,
  age,
  clock,
  empty,
  esc,
  group,
  header,
  noRuntime,
  more,
  plural,
  resultText,
  rows,
  runtimeUnavailable,
  skeleton,
  type Action,
  type Row,
  type Tone,
} from "./card.ts";
import { briefActionRows } from "./brief-actions.ts";
import { harnessKey, harnessName } from "./ui-kit.ts";

type Activity = { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
type Identity = { nodeId?: string; harness?: string; nativeSessionId?: string };

/** One session row, from a one-host radar, the fleet radar or the file sweep. */
type Session = {
  delivery?: ObservedSessionDelivery;
  identity?: Identity;
  host?: string;
  local?: boolean;
  title?: string | null;
  cwd?: string | null;
  repoName?: string | null;
  branch?: string | null;
  activity?: Activity;
  headline?: string | null;
  goal?: string | null;
  approval?: string | null;
  blockers?: string[];
  hasBlocker?: boolean;
  parentSessionId?: string | null;
  agentNickname?: string | null;
};

type Brief = {
  identity?: Identity;
  title?: string | null;
  cwd?: string | null;
  activity?: Activity;
  workspace?: { repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
  goal?: string | null;
  latestIntent?: string | null;
  recentActions?: unknown[];
  blockers?: string[];
};

type Machine = {
  host?: string;
  nodeName?: string | null;
  local?: boolean;
  reach?: "answering" | "no_answer";
  activity?: { agents?: number; working?: number; liveSessions?: number; runningWork?: number };
  projects?: { total?: number };
  error?: string;
  next?: string;
};

/** What a runtime-free Radar server says about its sweep, in the result's `_meta`. */
type Sweep = { read?: string; open?: number };
const SWEEP_META_KEY = "openscout/sweep";

type View =
  | { kind: "loading"; what: "radar" | "session" | "hosts" }
  | { kind: "radar"; scope: string; at: number; fleet: boolean; sessions: Session[]; nodeId: string | null; total: number; sweep: Sweep | null; gaps: string[] }
  | { kind: "session"; brief: Brief; ref: string | null; host: string | null; fromRadar: boolean; stale?: boolean }
  | { kind: "hosts"; machines: Machine[]; at: number }
  | { kind: "error"; what: "radar" | "session" | "hosts"; text: string; down: boolean };

let view: View = { kind: "loading", what: "radar" };
/** The radar a Peek came from, so Back returns to it. */
let radar: Extract<View, { kind: "radar" }> | null = null;
let input: Record<string, unknown> = {};
let busy = false;

const card = new Card("Radar", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function harnessLabel(raw: string | null | undefined): string | null {
  const key = harnessKey(raw);
  return key ? harnessName(key) : str(raw);
}

function needsYou(s: Session): boolean {
  return s.activity?.state === "waiting_for_approval" || Boolean(s.approval);
}

function working(s: Session): boolean {
  return s.activity?.state === "working";
}

function toneOf(s: Session): Tone {
  if (needsYou(s)) return "need";
  if (working(s)) return "work";
  if (s.activity?.state === "errored") return "bad";
  return "idle";
}

function ageOf(activity: Activity | undefined): string {
  if (typeof activity?.lastActivityAt === "number") return age(activity.lastActivityAt);
  if (typeof activity?.ageSeconds === "number") return age(Date.now() - activity.ageSeconds * 1000);
  return "";
}

function repoAt(repo: string | null | undefined, branch: string | null | undefined, cwd?: string | null): string | null {
  const name = str(repo) ?? (str(cwd) ? String(cwd).replace(/\/+$/u, "").split("/").pop() ?? null : null);
  if (!name) return str(branch);
  return str(branch) ? `${name} @ ${branch}` : name;
}

/** The exact ref `session_peek` takes: `<nodeId>/<harness>/<nativeSessionId>`. */
function exactRef(s: Session, nodeId: string | null): string | null {
  const id = s.identity;
  const node = str(id?.nodeId) ?? nodeId;
  if (!node || !str(id?.harness) || !str(id?.nativeSessionId)) return null;
  return `${node}/${id!.harness}/${id!.nativeSessionId}`;
}

/** The Scout page for one session; remote sessions keep their machine. */
function sessionPath(identity: Identity | undefined, host: string | null): string | null {
  const harness = harnessKey(identity?.harness) ?? str(identity?.harness);
  const native = str(identity?.nativeSessionId);
  if (!harness || !native) return null;
  const ref = encodeURIComponent(`session:${harness}:${native}`);
  return host ? `/sessions/hosts/${encodeURIComponent(host)}/${ref}` : `/sessions/${ref}`;
}

function rowOf(s: Session, fleet: boolean): Row {
  const title = str(s.headline) ?? str(s.title) ?? str(s.goal) ?? str(s.agentNickname) ?? repoAt(s.repoName, s.branch, s.cwd) ?? "Session";
  const waitingFor = str(s.approval) ?? (needsYou(s) ? str(s.blockers?.[0]) : null);
  return {
    key: s.identity?.nativeSessionId ? `${s.host ?? ""}|${s.identity.harness}|${s.identity.nativeSessionId}` : undefined,
    tone: toneOf(s),
    title,
    meta: [
      harnessLabel(s.identity?.harness),
      radarDeliveryLabel(s.delivery),
      repoAt(s.repoName, s.branch, s.cwd),
      s.parentSessionId ? "subagent" : null,
      fleet && s.host && !s.local ? s.host : null,
    ],
    detail: waitingFor,
    age: ageOf(s.activity),
  };
}

function sweepOf(result: CallToolResult): Sweep | null {
  const raw = (result._meta as Record<string, unknown> | undefined)?.[SWEEP_META_KEY] as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  return {
    read: str(raw.read)?.slice(0, 400) ?? undefined,
    open: typeof raw.open === "number" ? raw.open : undefined,
  };
}

function fromRadar(sc: Record<string, any>, result: CallToolResult): View {
  if (Array.isArray(sc.workingNow) || Array.isArray(sc.waitingOnOperator)) {
    const sessions: Session[] = [...(sc.waitingOnOperator ?? []), ...(sc.workingNow ?? [])];
    for (const group of Array.isArray(sc.recentlyFinished) ? sc.recentlyFinished : []) {
      if (group?.session) sessions.push(group.session);
    }
    const gaps = (Array.isArray(sc.cantSee) ? sc.cantSee : [])
      .map((gap: any) => (str(gap?.host) && str(gap?.why) ? `${gap.host}: ${gap.why}` : null))
      .filter((gap: string | null): gap is string => gap !== null);
    const machines = Array.isArray(sc.machines) ? sc.machines.length : 0;
    return {
      kind: "radar",
      scope: machines ? plural(machines, "machine") : "all machines",
      at: typeof sc.scannedAt === "number" ? sc.scannedAt : Date.now(),
      fleet: true,
      sessions,
      nodeId: null,
      total: sessions.length,
      sweep: null,
      gaps,
    };
  }
  const sessions: Session[] = Array.isArray(sc.sessions) ? sc.sessions : [];
  const on = str(input.on);
  const gaps = sc.availability === "partial" && Array.isArray(sc.sources) ? sourceGaps(sc.sources) : [];
  return {
    kind: "radar",
    scope: on ?? "this machine",
    at: typeof sc.scannedAt === "number" ? sc.scannedAt : Date.now(),
    fleet: false,
    sessions,
    nodeId: str(sc.nodeId),
    total: typeof sc.totalMatched === "number" ? sc.totalMatched : sessions.length,
    sweep: sweepOf(result),
    gaps,
  };
}

/** "Still scanning: Claude Code, Cursor +3" and "Could not read: Pi", for a partial radar. */
function sourceGaps(sources: Array<{ harness?: string; availability?: string }>): string[] {
  const names = (state: (a: string | undefined) => boolean) => sources
    .filter((source) => state(source?.availability))
    .map((source) => harnessLabel(source?.harness) ?? "a harness");
  const list = (label: string, all: string[]) =>
    all.length ? `${label}: ${all.slice(0, 3).join(", ")}${all.length > 3 ? ` +${all.length - 3}` : ""}` : null;
  return [
    list("Still scanning", names((a) => a === "not_scanned")),
    list("Could not read", names((a) => a === "unavailable" || a === "unknown")),
  ].filter((line): line is string => line !== null);
}

function hydrate(result: CallToolResult): void {
  busy = false;
  const what = view.kind === "loading" ? view.what : guessWhat(input);
  if (result.isError) {
    view = { kind: "error", what, text: firstSentence(resultText(result)) || "Scout could not read this.", down: runtimeUnavailable(result) };
    card.render();
    return;
  }
  const sc = (result.structuredContent ?? {}) as Record<string, any>;
  if (Array.isArray(sc.machines) && !Array.isArray(sc.sessions) && !Array.isArray(sc.workingNow)) {
    view = { kind: "hosts", machines: sc.machines, at: Date.now() };
  } else if (sc.schema === "scout.session-brief/v1" || ("workspace" in sc && "recentActions" in sc)) {
    view = { kind: "session", brief: sc as Brief, ref: exactRef(sc, null) ?? str(input.ref), host: str(input.on), fromRadar: false };
  } else {
    view = fromRadar(sc, result);
    radar = view.kind === "radar" ? view : radar;
    card.selected = null;
  }
  card.render();
}

function guessWhat(args: Record<string, unknown>): "radar" | "session" | "hosts" {
  if (str(args.ref) || str(args.nativeSessionId)) return "session";
  if ("host" in args) return "hosts";
  return "radar";
}

function firstSentence(text: string): string {
  const line = text.split("\n").find((part) => part.trim()) ?? "";
  return line.length > 240 ? `${line.slice(0, 237)}…` : line;
}

async function peek(): Promise<void> {
  if (!radar || !card.selected) return;
  const target = radar.sessions.find((s) => rowOf(s, radar!.fleet).key === card.selected);
  if (!target) return;
  const ref = exactRef(target, radar.nodeId);
  const host = target.host && !target.local ? target.host : str(input.on);
  if (!ref) return;
  if (!card.can("tools")) {
    await card.say(`Peek at Scout session ${ref}${host ? ` on ${host}` : ""}.`);
    return;
  }
  await readBrief(ref, host, true);
}

async function readBrief(ref: string, host: string | null, fromRadar: boolean): Promise<void> {
  const previous = view.kind === "session" ? view : null;
  busy = true;
  view = { kind: "loading", what: "session" };
  card.render();
  try {
    const result = await card.call({ name: "scout_session_peek", arguments: { ref, ...(host ? { on: host } : {}) } });
    busy = false;
    const sc = result.structuredContent as Record<string, unknown> | undefined;
    if (result.isError || !sc || sc.ok === false || !Array.isArray(sc.recentActions)) {
      view = { kind: "error", what: "session", text: firstSentence(resultText(result) || String(sc?.detail ?? "")) || "Scout could not read this session.", down: runtimeUnavailable(result) };
    } else {
      view = { kind: "session", brief: sc as Brief, ref, host, fromRadar };
    }
  } catch {
    busy = false;
    view = { kind: "error", what: "session", text: "Scout could not read this session.", down: false };
  }
  if (previous && view.kind === "error") view = { ...previous, stale: true };
  card.render();
}

async function retry(): Promise<void> {
  const what = view.kind === "error" ? view.what : "radar";
  const args = what === "hosts"
    ? { mode: "hosts", ...(str(input.host) ? { on: str(input.host)! } : {}) }
    : { mode: input.allHosts === true ? "fleet" : "local", ...(str(input.on) ? { on: str(input.on)! } : {}) };
  if (what === "session") {
    await card.say("Peek at that Scout session again.");
    return;
  }
  view = { kind: "loading", what };
  card.render();
  try {
    hydrate(await card.call({ name: "scout_radar_snapshot", arguments: args }));
  } catch {
    view = { kind: "error", what, text: "Scout did not answer.", down: false };
    card.render();
  }
}

function openAction(label: string, path: string | null, primary = true): Action | null {
  const url = path ? card.page(path) : null;
  return card.linkable(url) ? { id: `open:${path}`, label, primary, run: () => card.open(url) } : null;
}

function drawRadar(v: Extract<View, { kind: "radar" }>): string {
  const need = v.sessions.filter(needsYou);
  const run = v.sessions.filter((s) => !needsYou(s) && working(s));
  const rest = v.sessions.filter((s) => !needsYou(s) && !working(s));
  const sweep = v.sweep;
  // Without the runtime, rows that are neither waiting nor working are "recently updated", not idle.
  const recent = sweep ? rest : [];
  let room = ROW_CAP;
  const take = (list: Session[]) => {
    const shown = list.slice(0, Math.max(0, room));
    room -= shown.length;
    return shown;
  };
  const shownNeed = take(need);
  const shownRun = take(run);
  const shownRecent = take(recent);
  let body = "";
  if (shownNeed.length) body += group("Needs you", need.length) + rows(shownNeed.map((s) => rowOf(s, v.fleet)), card.selected);
  if (shownRun.length) body += group("Working", run.length) + rows(shownRun.map((s) => rowOf(s, v.fleet)), card.selected);
  if (shownRecent.length) body += group("Recently updated", recent.length) + rows(shownRecent.map((s) => rowOf(s, v.fleet)), card.selected);

  const hidden: string[] = [];
  if (need.length > shownNeed.length) hidden.push(`${need.length - shownNeed.length} waiting`);
  if (run.length > shownRun.length) hidden.push(`${run.length - shownRun.length} working`);
  if (recent.length > shownRecent.length) hidden.push(`${recent.length - shownRecent.length} recently updated`);
  const idle = sweep ? sweep.open ?? 0 : rest.length + Math.max(0, v.total - v.sessions.length);
  if (idle > 0) hidden.push(`${idle} idle`);

  if (!body) {
    body = empty(
      "Nothing needs you.",
      idle ? `No session is working right now. ${plural(idle, "session")} idle.` : "No session is working right now.",
    );
  } else if (hidden.length) {
    body += more(`+ ${hidden.join(", ")}`);
  }
  if (v.gaps.length) body += `<div class="c-read">${esc(v.gaps.join(" · "))}</div>`;
  if (sweep) {
    body += `<div class="c-read">${esc(sweep.read ?? "Read on this machine without the Scout runtime. No transcript was opened.")} The names and folders shown here go to Claude with this result.</div>`;
    return header("Radar", v.scope, clock(v.at)) + body + card.footer("Without the Scout runtime", [
      { id: "setup", label: "Set up Scout", primary: true, run: () => card.say("Help me set up Scout on this machine.") },
    ]);
  }
  const canPeek = shownNeed.length + shownRun.length + shownRecent.length > 0 && (card.can("tools") || card.can("message"));
  return header("Radar", v.scope, clock(v.at)) + body + card.footer(null, [
    canPeek ? { id: "peek", label: "Peek", needsSelection: true, disabled: busy, run: peek } : null,
    openAction("Open Sessions", "/sessions"),
  ]);
}

function drawSession(v: Extract<View, { kind: "session" }>): string {
  const b = v.brief;
  const harness = harnessLabel(b.identity?.harness);
  const where = repoAt(b.workspace?.repoName, b.workspace?.branch, b.cwd);
  const waiting = b.activity?.state === "waiting_for_approval" ? str(b.blockers?.[0]) : null;
  const facts: Array<[string, string | null]> = [
    ["Goal", str(b.goal)],
    ["Waiting for", waiting],
    ["Doing", str(b.latestIntent)],
    ["Files", typeof b.workspace?.changedCount === "number" && b.workspace.changedCount > 0 ? `${b.workspace.changedCount} changed` : null],
  ];
  const kv = facts.filter(([, value]) => value).map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join("");
  const steps = briefActionRows(b.recentActions ?? []).slice(-3).reverse().map((step): Row => ({
    tone: step.status === "failed" ? "bad" : step.status === "running" ? "idle" : "done",
    title: step.text + (step.count > 1 ? ` ×${step.count}` : ""),
    meta: [step.detailed && step.tool, step.status],
    age: typeof step.at === "number" ? age(step.at) : "",
  }));
  const ref = v.ref;
  const state = b.activity?.state === "waiting_for_approval" ? "waiting" : str(b.activity?.state);
  const body = `<div class="c-title">${esc(str(b.title) ?? str(b.goal)?.slice(0, 90) ?? "Session")}</div>`
    + (kv ? `<dl class="c-kv">${kv}</dl>` : "")
    + (steps.length ? group("Last steps") + rows(steps) : "");
  return header("Session", [harness, where].filter(Boolean).join(" · "), [state, ageOf(b.activity)].filter(Boolean).join(" · "))
    + body
    + card.footer(v.stale ? "Refresh failed. Showing the previous brief." : null, [
      v.fromRadar && radar ? { id: "back", label: "Back", run: () => { view = radar!; card.render(); } } : null,
      ref && card.can("tools")
        ? { id: "refresh", label: "Refresh", run: () => readBrief(ref, v.host, v.fromRadar) }
        : null,
      openAction("Open session", sessionPath(b.identity, v.host)),
    ]);
}

function drawHosts(v: Extract<View, { kind: "hosts" }>): string {
  const list = v.machines.slice(0, ROW_CAP).map((m): Row => {
    const answering = m.reach === "answering";
    const a = m.activity ?? {};
    const projects = m.projects?.total;
    return {
      tone: !answering ? "off" : (a.working ?? 0) > 0 ? "work" : "done",
      title: str(m.host) ?? str(m.nodeName) ?? "Machine",
      meta: answering
        ? [
          m.local ? "this machine" : null,
          (a.working ?? 0) > 0 ? `${a.working} working` : "idle",
          a.liveSessions ? plural(a.liveSessions, "live session") : null,
          typeof projects === "number" ? plural(projects, "project") : null,
        ]
        : [m.local ? "this machine" : null, "not answering", str(m.error)],
      detail: !answering ? str(m.next) : null,
    };
  });
  const answering = v.machines.filter((m) => m.reach === "answering").length;
  const body = list.length
    ? rows(list) + (v.machines.length > ROW_CAP ? more(`+ ${v.machines.length - ROW_CAP} more`) : "")
    : empty("No machines yet.", "This machine has not joined a mesh.");
  return header("Hosts", `${answering} of ${plural(v.machines.length, "machine")} answering`, clock(v.at))
    + body
    + card.footer(null, [openAction("Open Hosts", "/hosts")]);
}

function draw(): string {
  switch (view.kind) {
    case "loading": {
      const name = view.what === "hosts" ? "Hosts" : view.what === "session" ? "Session" : "Radar";
      return header(name, null, "reading…") + skeleton(3);
    }
    case "radar":
      return drawRadar(view);
    case "session":
      return drawSession(view);
    case "hosts":
      return drawHosts(view);
    case "error": {
      if (view.down) return noRuntime(card, view.what === "hosts" ? "Hosts" : view.what === "session" ? "Peek" : "Radar");
      const name = view.what === "hosts" ? "Hosts" : view.what === "session" ? "Session" : "Radar";
      const path = view.what === "hosts" ? "/hosts" : "/sessions";
      return header(name)
        + empty("Scout could not read this.", view.text)
        + card.footer(null, [
          view.what === "session" && radar
            ? { id: "back", label: "Back", run: () => { view = radar!; card.render(); } }
            : card.can("tools") ? { id: "retry", label: "Try again", run: retry } : null,
          openAction(name === "Session" ? "Open Sessions" : `Open ${name}`, path),
        ]);
    }
  }
}

card.start({
  input: (params: ToolInput) => {
    input = (params.arguments ?? {}) as Record<string, unknown>;
    view = { kind: "loading", what: guessWhat(input) };
    card.render();
  },
  result: hydrate,
});
