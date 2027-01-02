/**
 * How a session brief reads. A brief mixes words a person wrote with Scout's
 * delivery wrapping and raw tool calls. These helpers keep the words, name each
 * step in a verb and an object, and never add meaning the brief does not carry.
 */
import { briefActionRows } from "./brief-actions.ts";

const REDACTED = "[redacted]";

/** True when nothing but redaction marks is left to read. */
export function isRedacted(raw: unknown): boolean {
  return typeof raw === "string" && raw.includes(REDACTED) && !/[\p{L}\p{N}]/u.test(raw.replaceAll(REDACTED, ""));
}

const DELIVERY = ["routed", "waking", "queued"].map((state) => `delivery: ${state} · `);

/** The words before Scout's delivery line, which the brief's length limit can cut anywhere: `… delive…`. */
function beforeDelivery(text: string): string {
  const whole = text.search(/ delivery: (?:routed|waking|queued) · /);
  if (whole >= 0) return text.slice(0, whole);
  const at = text.lastIndexOf(" d"), tail = text.slice(at + 1), start = tail.replace(/(?:…|\.{3})$/, "");
  if (at < 0 || !DELIVERY.some((line) => line.startsWith(start))) return text;
  const words = text.slice(0, at).trimEnd();
  // Without a full stop before it, the cut word may be the person's own. Either way the text was cut here.
  return /[.!?…]$/.test(words) ? words : start === tail ? text : `${words}…`;
}

/**
 * The words in a title, ask or statement without the header Scout puts on a
 * delivered ask (`⌖ from → to · ask:ref › words delivery: … · session: …`).
 * Null when the header is all there is.
 */
export function humanText(raw: unknown): string | null {
  if (typeof raw !== "string" || isRedacted(raw)) return null;
  let text = raw.replace(/\s+/g, " ").trim();
  if (text.startsWith("⌖ ")) {
    const words = text.indexOf("› ");
    text = words < 0 ? "" : beforeDelivery(text.slice(words + 2));
  }
  text = text.replace(/ ?<!-- SCOUT .*$/, "")
    .replace(/ ?\((?:(?:From|For your information, from) (?:unverified sender )?\S+ through Scout\.|Via Scout\.)[^()]*(?:\)(?: Scout task \S+)?)?$/, "")
    .replace(/^#{1,6} /, "")
    .trim();
  return /[\p{L}\p{N}]/u.test(text) && !isRedacted(text) ? text : null;
}

const folded = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether `text` says nothing beyond `shown`: the same words, or the start of them. */
function repeats(text: string, shown: string): boolean {
  const a = folded(text), b = folded(shown);
  return a === b || (a.length >= 16 && b.startsWith(a));
}

/** Whether one text is the other, or the other cut short. */
export function sameText(a: string | null, b: string | null): boolean {
  return Boolean(a && b) && (repeats(a!, b!) || repeats(b!, a!));
}

/** What `text` adds to words already shown above it. Null when it only repeats them. */
export function newWords(text: string | null, shown: string | null | undefined): string | null {
  if (!text || !shown) return text;
  if (repeats(text, shown)) return null;
  const opening = shown.replace(/[\s.!?]+$/, "");
  if (!text.toLowerCase().startsWith(opening.toLowerCase())) return text;
  return /^[.!?]+\s+(.*[\p{L}\p{N}].*)$/su.exec(text.slice(opening.length))?.[1] ?? text;
}

/** The opening statement, and the rest when there is enough of it to set apart. */
export function splitLead(text: string): [lead: string, rest: string | null] {
  if (text.length <= 140) return [text, null];
  for (const stop of text.matchAll(/[.!?](?= +[\p{Lu}`"“(])/gu)) {
    const end = stop.index + 1;
    if (end > 200) break;
    // Not after a list number such as `2.`, and not after a bare `Done.`
    if (end >= 24 && !/\s\d+$/.test(text.slice(0, end - 1))) return [text.slice(0, end), text.slice(end).trim()];
  }
  return [text, null];
}

/** Repo and branch, once. A worktree is often named after its branch. */
export function placeOf(repo: string | null, branch: string | null): { repo: string | null; branch: string | null } {
  if (!repo || !branch) return { repo, branch };
  const r = folded(repo), b = folded(branch);
  if (r === b || (r.includes(" ") && b.endsWith(` ${r}`))) return { repo: null, branch };
  if (b.includes(" ") && r.endsWith(` ${b}`)) return { repo, branch: null };
  return { repo, branch };
}

const PATH = /(^|[\s"'=(])((?:~|\/(?:Users|home|private|tmp|var|Volumes|opt|usr|mnt|root|srv|workspaces?))\/[^\s"'`;|&<>()]*)/g;

/** The folders a session works in: where it runs, then its worktree. */
export type Folders = Array<string | null | undefined>;

/** Paths relative to the session's folders; long paths elsewhere by file name. Redaction marks stay. */
export function shortPaths(text: string, folders: Folders = []): string {
  const roots = folders.map((folder) => folder?.replace(/\/+$/, "")).filter((root): root is string => Boolean(root))
    .flatMap((root) => [root, root.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~")]);
  let out = text;
  for (const path of roots) {
    const at = `(^|[\\s"'=(:])${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
    out = out.replace(new RegExp(`${at}/(?=[^\\s"'])`, "g"), "$1").replace(new RegExp(`${at}/?(?=$|[\\s"';&|)])`, "g"), "$1.");
  }
  return out
    .replace(PATH, (all, before: string, path: string) => {
      const parts = path.split("/").filter(Boolean);
      return path.includes(REDACTED) || (parts.length <= 3 && path.length <= 32) ? all : `${before}…/${parts.at(-1)}`;
    })
    .replace(/\bgit -C (["']?)\.\1 /g, "git ")
    .replace(/^cd (["']?)\.\1 ?(?:&&|;) ?/, "");
}

export type BriefStep = {
  /** `Ran`, `Running`, or `Run` when it failed. Empty for a step told in prose. */
  verb: string;
  text: string;
  /** The recorded target, for a tooltip. */
  full: string;
  /** Prose rather than a command, path or tool name. */
  prose: boolean;
  /** Says only that something happened: the target is redacted or was not recorded. */
  vague?: boolean;
  status: "running" | "failed" | "done";
  count: number;
  at: number | null;
};

type Verb = [done: string, running: string, failed: string, unnamed: string];

function verbOf(kind: string, tool: string): Verb {
  if (kind === "command" || /^(?:bash|exec_command|(?:local_)?shell|shell_command|run(?:_command)?)$/i.test(tool)) return ["Ran", "Running", "Run", "command"];
  if (kind === "file_change" || /^(?:(?:multi|notebook)?edit|write)(?:_file)?$|^apply_patch$/i.test(tool)) return ["Edited", "Editing", "Edit", "file"];
  if (kind === "subagent") return ["Delegated", "Delegating", "Delegate", "task"];
  if (/^(?:read|view)(?:_file)?$/i.test(tool)) return ["Read", "Reading", "Read", "file"];
  if (/grep|glob|search/i.test(tool)) return ["Searched", "Searching", "Search", "query"];
  return ["Used", "Using", "Use", "tool"];
}

/** Recent steps in the runtime's order, each as a verb and what it acted on. */
export function briefSteps(actions: unknown[], folders?: Folders): BriefStep[] {
  return briefActionRows(actions).map((row): BriefStep => {
    const status = row.status === "failed" || row.status === "running" ? row.status : "done";
    const base = { full: row.text, status, count: row.count, at: row.at } as const;
    // A summary beside a target, or an entry with no tool, is already a sentence.
    if (!row.tool || (row.target && row.target !== row.text)) return { ...base, verb: "", text: row.text, prose: true };
    const verb = verbOf(row.kind, row.tool), word = verb[status === "running" ? 1 : status === "failed" ? 2 : 0];
    if (isRedacted(row.text)) return { ...base, verb: word, text: `redacted ${verb[3]}`, prose: true, vague: true };
    const tool = row.tool.split("__").at(-1)!, named = verb[0] === "Used";
    if (!row.detailed) return named || verb[3] === "query" ? { ...base, verb: word, text: tool, prose: false } : { ...base, verb: word, text: `a ${verb[3]}`, prose: true, vague: true };
    const target = shortPaths(row.text, folders);
    return { ...base, verb: word, text: named ? `${tool} ${target}` : target, prose: row.kind === "subagent" };
  });
}

const WORD = `(?:"[^"]*"|'[^']*'|\\S+)`;
const CHANGE_FOLDER = new RegExp(`^cd ${WORD} ?(?:&&|;) ?`);
const GIT_OPTIONS = new RegExp(`^git(?: (?:-[Cc] ${WORD}|--(?:no-pager|git-dir=\\S+|work-tree=\\S+)))+ `);

/** What a command runs, such as `git grep` or `bun test`: no folder to run it in, flags or long arguments. */
export function commandName(command: string): string {
  const run = command.replace(CHANGE_FOLDER, "").replace(GIT_OPTIONS, "git ");
  if (/^(?:set|for|while|until|if|case|export|function)\s|^[({[]/.test(run)) return "a script";
  const words: string[] = [];
  for (const word of run.split(/\s(?:&&|\|\|?|<<)|;/)[0]!.split(" ")) {
    if (!words.length && /^\w+=/.test(word)) continue;
    if (words.length === 3 || /^[-"'$<>(]/.test(word)) break;
    words.push(word.startsWith("@") ? word : word.replace(/^.*\/(?=.)/, ""));
  }
  return words.join(" ") || "a command";
}

export type BriefNotice = { label: string | null; text: string; tone: "ask" | "bad" };

/** What stops the session, from the runtime's blocker line. What the operator must decide on stays exact. */
export function briefNotice(raw: string | null | undefined, errored: boolean, folders?: Folders): BriefNotice | null {
  const line = raw?.trim();
  if (!line) return null;
  const read = (pattern: RegExp) => pattern.exec(line);
  let hit = read(/^Failed (\S+?)(?: \(exit (-?\d+)\))?(?:: ([^]+))?$/);
  if (hit) return { label: `${hit[1]} failed${hit[2] ? `, exit ${hit[2]}` : ""}`, text: hit[3] ? shortPaths(hit[3], folders) : "", tone: "bad" };
  hit = read(/^Awaiting approval for ([^:]+)(?:: ([^]+))?$/);
  if (hit) return { label: `Approve ${hit[1]}?`, text: hit[2] ?? "", tone: "ask" };
  hit = read(/^Awaiting (?:answer|choice)(?: \([^)]*\))?: ([^]+)$/);
  if (hit) return { label: "Question for you", text: hit[1]!, tone: "ask" };
  hit = read(/^Blocker: ([^]+)$/);
  if (hit) return { label: "Blocked", text: hit[1]!, tone: "ask" };
  return { label: null, text: line, tone: errored ? "bad" : "ask" };
}
