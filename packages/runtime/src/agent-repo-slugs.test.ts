import { expect, test } from "bun:test";
import { createAgentRepoSlugResolver } from "./agent-repo-slugs.js";

type Snapshot = Parameters<typeof createAgentRepoSlugResolver>[0];

test("resolves from the first endpoint with a root, then the workspace qualifier, and scans endpoints once", () => {
  let scans = 0;
  const endpoints = {
    a1: { id: "a1", agentId: "a", projectRoot: "  " },
    a2: { id: "a2", agentId: "a", cwd: "/srv/code/widgets " },
    a3: { id: "a3", agentId: "a", projectRoot: "/srv/code/later" },
    b1: { id: "b1", agentId: "b" },
  };
  const resolve = createAgentRepoSlugResolver({
    get endpoints() { scans += 1; return endpoints; },
    agents: { b: { id: "b", workspaceQualifier: " main " }, c: { id: "c", workspaceQualifier: " " } },
  } as unknown as Snapshot);

  expect(scans).toBe(0);
  expect(["a", "b", "c", "missing", null, undefined].map(resolve)).toEqual(["widgets", "main", null, null, null, null]);
  for (let index = 0; index < 1_000; index += 1) resolve("a");
  expect(scans).toBe(1);
});
