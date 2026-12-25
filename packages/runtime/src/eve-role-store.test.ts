import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalEveRoleStore } from "./eve-role-store.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "scout-role-cascade-"));
  roots.push(root);
  return root;
}

function writeRole(agentsDir: string, slug: string, instructions: string): void {
  mkdirSync(join(agentsDir, slug), { recursive: true });
  writeFileSync(join(agentsDir, slug, "instructions.md"), instructions, "utf8");
}

/** Longest gap between event-loop turns while `work` runs. */
async function longestBlockMs(work: () => Promise<unknown>): Promise<number> {
  let longest = 0;
  let last = performance.now();
  const tick = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; };
  const timer = setInterval(tick, 1);
  await work();
  tick();
  clearInterval(timer);
  return longest;
}

describe("role cascade", () => {
  test("lists roles from one cascade and keeps the event loop turning with many context dirs", async () => {
    const root = tempRoot();
    const globalAgents = join(root, "host", ".agents");
    writeRole(globalAgents, "lead", "host lead");
    // Each project carries `.agents/skills`, a folder that is not a role. When
    // every such folder repeated the whole cascade, this cost projects² probes.
    const contextDirs = Array.from({ length: 300 }, (_, index) => {
      const project = join(root, "work", `project-${index}`);
      mkdirSync(join(project, ".agents", "skills"), { recursive: true });
      return project;
    });
    let cascades = 0;
    const store = openLocalEveRoleStore({
      env: { OPENSCOUT_GLOBAL_AGENTS_DIR: globalAgents },
      resolveContextDirs: () => { cascades += 1; return contextDirs; },
    });

    let slugs: string[] = [];
    const blockedMs = await longestBlockMs(async () => { slugs = (await store.listRoles()).map((role) => role.slug); });

    expect(slugs).toEqual(["lead"]);
    expect(cascades).toBe(1);
    // The quadratic scan held the thread for seconds here; one cascade takes milliseconds.
    expect(blockedMs).toBeLessThan(250);
  });

  test("the nearest root with a valid role folder wins, in listing and in lookup", async () => {
    const root = tempRoot();
    const workspace = join(root, "workspace");
    const repo = join(workspace, "widgets");
    const globalAgents = join(root, "host", ".agents");
    mkdirSync(join(repo, ".git"), { recursive: true });
    // Empty in the repo, so the workspace copy is the first valid one.
    mkdirSync(join(repo, ".agents", "planner"), { recursive: true });
    writeRole(join(repo, ".agents"), "lead", "repo lead");
    for (const slug of ["lead", "planner"]) writeRole(join(workspace, ".agents"), slug, `workspace ${slug}`);
    for (const slug of ["lead", "planner", "scribe"]) writeRole(globalAgents, slug, `host ${slug}`);

    const store = openLocalEveRoleStore({
      env: { OPENSCOUT_GLOBAL_AGENTS_DIR: globalAgents },
      // A context dir from another machine has no directory here.
      resolveContextDirs: () => [join(root, "missing", "elsewhere"), repo],
    });
    const summary = (role: { slug: string; origin?: string; scope: string; instructions: string } | null) =>
      role && [role.slug, role.origin, role.scope, role.instructions];
    const expected = [
      ["lead", "repo", "repo.widgets", "repo lead"],
      ["planner", "workspace", "*", "workspace planner"],
      ["scribe", "local", "*", "host scribe"],
    ];

    expect((await store.listRoles()).map(summary)).toEqual(expected);
    for (const role of expected) {
      expect(summary(await store.getCachedRole(role[0]!))).toEqual(role);
      expect(summary(await store.getRole(role[0]!))).toEqual(role);
    }
    expect(await store.getRole("absent")).toBeNull();
  });
});
