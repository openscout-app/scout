import { expect, test } from "bun:test";
import { answerTeamComment, describeThreads, parseShareDays, readTeamComments, shareShowWithTeam } from "./team-share.ts";

const env = { OPENSCOUT_WEB_PORT: "43999" } as NodeJS.ProcessEnv;
const answer = (status: number, body: object) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

test("asks the app on this computer to share one artifact with the named audience", async () => {
  let asked: { url: string; body: unknown } | undefined;
  const shared = await shareShowWithTeam(env, { showId: "one", reader: "Ben", space: "Design" }, (async (url: string, init: RequestInit) => {
    asked = { url, body: JSON.parse(String(init.body)) };
    return Response.json({ link: "https://openscout.app/shared/x/y", title: "One", reader: "acct_1", spaceTitle: "Design", revision: 1 });
  }) as unknown as typeof fetch);
  expect(asked).toEqual({ url: "http://127.0.0.1:43999/api/team/share", body: { showId: "one", reader: "Ben", space: "Design" } });
  expect(shared.link).toBe("https://openscout.app/shared/x/y");
});

test("says what to do when the app cannot share", async () => {
  const share = (fetchImpl: typeof fetch) => shareShowWithTeam(env, { showId: "one", reader: "everyone" }, fetchImpl);
  await expect(share(answer(401, { error: "team_not_connected" }))).rejects.toThrow("Studio > Artifacts > Team");
  await expect(share(answer(409, { error: "choose_space", spaces: [{ title: "Design" }, { title: "Ops" }] }))).rejects.toThrow("Design, Ops");
  await expect(share(answer(400, { error: "person_not_found", people: ["Ben"] }))).rejects.toThrow("Choose one of: Ben.");
  await expect(share(answer(404, {}))).rejects.toThrow("Update it");
  await expect(share((async () => { throw new TypeError("refused"); }) as unknown as typeof fetch)).rejects.toThrow("isn't running");
});

test("reads how long a share lasts", () => {
  expect(["7d", "30", "never", "0", "2w", "400d"].map(parseShareDays)).toEqual([7, 30, null, undefined, undefined, undefined]);
});

test("reads open threads and answers one by its link", async () => {
  const asked: { url: string; method?: string; body?: unknown }[] = [];
  const app = (body: object) => (async (url: string, init: RequestInit) => {
    asked.push({ url, method: init.method, body: init.body && JSON.parse(String(init.body)) });
    return Response.json(body);
  }) as unknown as typeof fetch;
  const words = { by: "Ben", via: null, created: 1 };
  const link = "https://openscout.app/shared/x/y";
  const thread = { ...words, on: "Home", link: link + "?comment=c1", revision: 1, resolved: false, body: "Too tight", anchor: { x: 0.5, y: 0.25, time: 65 }, replies: [] };
  const read = await readTeamComments(env, link, app({ title: "Release", threads: [
    { ...thread, replies: [{ ...words, by: "Ada", via: "designer", body: "Loosened" }] }, { ...thread, resolved: true, body: "Done already" }] }));
  expect(describeThreads(read)).toBe(["Release: 1 open thread, 1 resolved", "", "Home (at 50% across, 25% down, at 1:05)",
    "  Ben: Too tight", "    designer for Ada: Loosened", `  ${link}?comment=c1`].join("\n"));
  await answerTeamComment(env, { link: thread.link, text: "Fixed", via: "designer" }, app({ link: thread.link }));
  expect(asked).toEqual([{ url: `http://127.0.0.1:43999/api/team/comments?link=${encodeURIComponent(link)}`, method: undefined, body: undefined },
    { url: "http://127.0.0.1:43999/api/team/comments", method: "POST", body: { link: thread.link, text: "Fixed", via: "designer" } }]);
});
