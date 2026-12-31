import { readWebAuthToken, resolveWebPort } from "@openscout/runtime/local-config";
import { ScoutCliError } from "../shared/errors.ts";

export type TeamShare = { link: string; title: string; reader: string; spaceTitle: string; revision: number; expires?: number | null };
type Refusal = { error?: string; spaces?: Array<{ title: string }>; people?: string[] };

const list = (names: string[] | undefined) => (names?.length ? ` Choose one of: ${names.join(", ")}.` : "");

/** What went wrong, and the one thing that fixes it. */
export function teamShareRefusal(body: Refusal): string {
  switch (body.error) {
    case "team_not_connected": return "Scout isn't connected to a team yet. Open Scout, go to Studio > Artifacts > Team, and choose Connect.";
    case "choose_space": return `Say which team space with --space.${list(body.spaces?.map(space => space.title))}`;
    case "person_not_found": return `Nobody by that name is in this space.${list(body.people)}`;
    case "invalid_link": return "That isn't a link to something shared with your team.";
    case "comment_not_found": return "That comment is gone, or it is on a version you can't open.";
    case "artifact_not_found": return "It is no longer shared, or you can't open it.";
    case "no_team_space": return "You aren't in a team space that can hold artifacts yet.";
    case "file_too_large": return "That file is over 100 MB, which is the most a shared artifact can be.";
    case "file_space_limit": return "This team space has no room left for files.";
    case "not_found": case undefined: return "This version of the Scout app can't share with a team yet. Update it and try again.";
    default: return `Couldn't share it (${body.error}).`;
  }
}

/** `7d`, `7` or `never`. Undefined for anything else. */
export function parseShareDays(value: string): number | null | undefined {
  if (value === "never") return null;
  const days = Number(/^(\d{1,3})d?$/.exec(value)?.[1]);
  return days >= 1 && days <= 365 ? days : undefined;
}

/** The Scout app on this computer holds the team connection, so it does the asking. The CLI never sees that credential. */
async function askApp<T>(env: NodeJS.ProcessEnv, path: string, body: object | undefined, fetchImpl: typeof fetch): Promise<T> {
  const token = readWebAuthToken(env);
  const port = env.OPENSCOUT_WEB_PORT?.trim() || String(resolveWebPort());
  const response = await fetchImpl(`http://127.0.0.1:${port}/api/team/${path}`, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(180_000),
  }).catch(() => null);
  if (!response) throw new ScoutCliError("The Scout app isn't running on this computer. Open it and try again.");
  const answer = await response.json().catch(() => ({})) as T & Refusal;
  if (!response.ok) throw new ScoutCliError(teamShareRefusal(answer));
  return answer;
}

export async function shareShowWithTeam(
  env: NodeJS.ProcessEnv,
  request: { showId: string; reader: string; space?: string; days?: number | null },
  fetchImpl: typeof fetch = fetch,
): Promise<TeamShare> {
  const shared = await askApp<TeamShare>(env, "share", request, fetchImpl);
  if (!shared.link) throw new ScoutCliError(teamShareRefusal({}));
  return shared;
}

type Words = { by: string; via: string | null; body: string; created: number };
export type TeamThread = Words & { on: string; link: string; revision: number; resolved: boolean; replies: Words[];
  anchor: { x?: number; y?: number; time?: number; section?: string } | null };
export type TeamThreads = { title: string; threads: TeamThread[] };

export const readTeamComments = (env: NodeJS.ProcessEnv, link: string, fetchImpl: typeof fetch = fetch) =>
  askApp<TeamThreads>(env, "comments?" + new URLSearchParams({ link }), undefined, fetchImpl);
export const answerTeamComment = (env: NodeJS.ProcessEnv, request: { link: string; text: string; via: string }, fetchImpl: typeof fetch = fetch) =>
  askApp<{ link: string }>(env, "comments", request, fetchImpl);

/** Open threads, oldest first, each with the link that answers it. */
export function describeThreads({ title, threads }: TeamThreads): string {
  const open = threads.filter(thread => !thread.resolved);
  const settled = threads.length - open.length;
  const who = ({ by, via }: Words) => (via ? `${via} for ${by}` : by);
  const where = ({ anchor }: TeamThread) => [
    anchor?.x === undefined || anchor.y === undefined ? "" : `at ${Math.round(anchor.x * 100)}% across, ${Math.round(anchor.y * 100)}% down`,
    anchor?.time === undefined ? "" : `at ${Math.floor(anchor.time / 60)}:${String(Math.floor(anchor.time % 60)).padStart(2, "0")}`,
    anchor?.section ? `on passage ${anchor.section}` : "",
  ].filter(Boolean).join(", ");
  const said = (words: Words, lead: string) => `${lead}${who(words)}: ${words.body.replaceAll("\n", "\n" + " ".repeat(lead.length + 2))}`;
  return [
    `${title}: ${open.length} open ${open.length === 1 ? "thread" : "threads"}${settled ? `, ${settled} resolved` : ""}`,
    ...open.map(thread => ["", `${thread.on}${where(thread) ? ` (${where(thread)})` : ""}`,
      said(thread, "  "), ...thread.replies.map(reply => said(reply, "    ")), `  ${thread.link}`].join("\n")),
  ].join("\n");
}
