import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { parseWatchAttachment } from "@openscout/protocol";
import { watchRequestFromFlags } from "../../lib/watch-flags.ts";
import { createScoutCommandContext } from "../context.ts";
import { parseRoleCommandOptions, runRoleCommand } from "./role.ts";

async function withRuntime(capabilities: string[], run: (role: (...args: string[]) => Promise<string>, requests: Array<{ path: string; body?: unknown }>) => Promise<void>) {
  const requests: Array<{ path: string; body?: unknown }> = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/node") return Response.json({ id: "node", capabilities });
      const body = request.method === "POST" ? await request.json() as { scope?: unknown } : undefined;
      requests.push({ path: pathname, body });
      if (pathname.endsWith("/pass")) return Response.json({ flightId: null, started: false, behind: false });
      if (pathname === "/v1/roles/slots") {
        return Response.json({ slots: [{
          assignment: { id: "role-1", agentId: "watcher:design", scope: { kind: "project", projectRoot: "/repo" } }, behind: null, pass: null,
          slot: { sentences: [{ text: "Rows drift.", cites: ["file:a.ts"] }] },
          watch: { assignmentId: "role-1", lastCheckedAt: 1, nextCheckAt: 2, lastPassAt: null, lastOutcome: "unchanged", quietChecks: 7, openPoints: [], clues: [] },
        }] });
      }
      return Response.json({ assignment: { id: "role-1", agentId: "watcher:design", scope: body?.scope } }, { status: 201 });
    },
  });
  try {
    await run(async (...args) => {
      const lines: string[] = [];
      await runRoleCommand(createScoutCommandContext({
        cwd: "/repo", env: { OPENSCOUT_BROKER_URL: `http://127.0.0.1:${server.port}` }, outputMode: "plain",
        stdout: (line) => lines.push(line), stderr: () => undefined, isTty: false,
      }), args);
      return lines.join("\n");
    }, requests);
  } finally {
    server.stop(true);
  }
}

describe("scout role for watchers", () => {
  test("attaches a setup to a project or a mission, with files named from the project root", async () => {
    await withRuntime(["scout.watch-setups/v1"], async (role, requests) => {
      const text = await role("assign", "--role", "watcher", "--setup", "design", "--project", ".", "--every", "4h",
        "--anchor", "/repo/STORY.md", "--anchor", "https://example.com/take", "--path", "src/ui", "--path", "docs");
      expect(text).toContain("Watching /repo (role-1)");
      expect(requests[0]!.body).toMatchObject({
        roleId: "watcher", scope: { kind: "project", projectRoot: "/repo" }, enforceSingleHolder: true,
        watch: { setup: "design", every: "4h", anchors: ["STORY.md", "https://example.com/take"], paths: ["src/ui", "docs"] },
      });
      expect(requests[0]!.body).not.toHaveProperty("agentId");

      await role("assign", "--role", "watcher", "--mission", "work-1", "--project", "/other", "--session", "warm", "--execution-mode", "workload", "--allow-multiple");
      expect(requests[1]!.body).toMatchObject({
        scope: { kind: "mission", missionId: "work-1" }, projectRoot: "/other", watch: { session: "warm", executionMode: "workload" }, enforceSingleHolder: false,
      });
    });
  });

  test("an older runtime is refused before anything is assigned", async () => {
    await withRuntime([], async (role, requests) => {
      await expect(role("assign", "--role", "watcher", "--project", ".")).rejects.toThrow("scout.watch-setups/v1");
      expect(requests).toEqual([]);
    });
  });

  test("shows when a watcher looks next, and runs one on request", async () => {
    await withRuntime(["scout.watch-setups/v1"], async (role, requests) => {
      const text = await role("slots", "--role", "watcher");
      expect(text).toContain("7 quiet checks");
      expect(text).toContain("Rows drift. [file:a.ts]");
      expect(await role("run", "role-1", "--if-changed")).toContain("Nothing changed");
      expect(requests.at(-1)).toEqual({ path: "/v1/roles/slots/role-1/pass", body: { trigger: "manual", ifChanged: true } });
    });
  });

  test("other roles still need an agent and take no watcher settings", () => {
    expect(() => parseRoleCommandOptions(["assign", "--role", "pm", "--standing"])).toThrow("--agent");
    expect(() => parseRoleCommandOptions(["assign", "--role", "pm", "--agent", "a", "--standing", "--every", "1h"])).toThrow("--role watcher");
    expect(parseRoleCommandOptions(["assign", "--role", "orchestrator", "--agent", "a", "--mission", "work-1"])).toEqual({
      command: "assign", roleId: "orchestrator", agentId: "a", scope: "mission", missionId: "work-1", projectRoot: undefined,
      assignedById: "operator", allowMultiple: false, json: false,
    });
  });

  test("resolves absolute watcher flags inside the project across symlinked path aliases", () => {
    const base = mkdtempSync(join(tmpdir(), "scout-watch-flags-"));
    const realProject = join(realpathSync(base), "repo");
    const aliasProject = join(base, "alias-repo");
    try {
      mkdirSync(join(realProject, "src"), { recursive: true });
      writeFileSync(join(realProject, "src", "inbox.ts"), "export const items = 1;\n");
      symlinkSync(realProject, aliasProject);

      const fromAlias = watchRequestFromFlags(
        { setup: "watcher", anchors: [join(aliasProject, "STORY.md")], paths: [join(aliasProject, "src", "inbox.ts")] },
        realProject,
      );
      expect(fromAlias).toEqual({ setup: "watcher", anchors: ["STORY.md"], paths: ["src/inbox.ts"] });
      expect(parseWatchAttachment(fromAlias).ok).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
