import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadResolvedRelayAgents, writeOpenScoutSettings } from "./setup.js";
import {
  collectUserLevelProjectRootHints,
  decodeClaudeProjectsSlug,
  encodeClaudeProjectsSlug,
} from "./user-project-hints.js";

const hintTestDirs = new Set<string>();

afterEach(() => {
  for (const d of hintTestDirs) {
    rmSync(d, { recursive: true, force: true });
  }
  hintTestDirs.clear();
});

describe("decodeClaudeProjectsSlug", () => {
  test("inverts Claude Code slash-to-hyphen encoding", () => {
    expect(decodeClaudeProjectsSlug("-Users-me-dev-openscout")).toBe("/Users/me/dev/openscout");
  });

  test("returns null for invalid slugs", () => {
    expect(decodeClaudeProjectsSlug("no-leading-dash")).toBeNull();
    expect(decodeClaudeProjectsSlug("")).toBeNull();
    expect(decodeClaudeProjectsSlug(".")).toBeNull();
  });
});

describe("collectUserLevelProjectRootHints", () => {
  test("discovers existing directory from ~/.claude/projects slug", async () => {
    const base = join(tmpdir(), `cc_hints_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    hintTestDirs.add(base);
    const repo = join(base, "from_claude_slug");
    const projectsRoot = join(base, ".claude", "projects");
    const slug = encodeClaudeProjectsSlug(repo);
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "CLAUDE.md"), "# x\n", "utf8");
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(join(projectsRoot, slug), { recursive: true });

    const hints = await collectUserLevelProjectRootHints({ home: base });
    expect(hints.some((p) => resolve(p) === resolve(repo))).toBe(true);
  });

  test("parses Claude session cwd values and normalizes them to the enclosing project root", async () => {
    const base = join(tmpdir(), `cc_session_hints_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    hintTestDirs.add(base);
    const repo = join(base, "from_claude_session");
    const nested = join(repo, "packages", "ui");
    const slug = encodeClaudeProjectsSlug(repo);

    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(base, ".claude", "projects", slug), { recursive: true });
    writeFileSync(
      join(base, ".claude", "projects", slug, "session.jsonl"),
      `${JSON.stringify({ cwd: nested, gitBranch: "feature/ui" })}\n`,
      "utf8",
    );

    const hints = await collectUserLevelProjectRootHints({ home: base });
    expect(hints.some((p) => resolve(p) === resolve(repo))).toBe(true);
    expect(hints.some((p) => resolve(p) === resolve(nested))).toBe(false);
  });

  test("parses Codex history.jsonl for absolute directory paths", async () => {
    const base = join(tmpdir(), `cx_hints_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    hintTestDirs.add(base);
    const repo = join(base, "from-codex-history");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(base, ".codex"), { recursive: true });
    writeFileSync(
      join(base, ".codex", "history.jsonl"),
      `${JSON.stringify({ cwd: repo, meta: { workspace: "/nope/not-real" } })}\n`,
      "utf8",
    );

    const hints = await collectUserLevelProjectRootHints({ home: base });
    expect(hints.some((p) => resolve(p) === resolve(repo))).toBe(true);
  });
});

describe("transcript hint cache", () => {
  function fixture() {
    const base = join(tmpdir(), `hint_cache_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    hintTestDirs.add(base);
    const project = (name: string) => {
      const root = join(base, name);
      mkdirSync(join(root, ".git"), { recursive: true });
      return root;
    };
    const sessions = join(base, ".claude", "projects", "sessions");
    mkdirSync(sessions, { recursive: true });
    const session = join(sessions, "session.jsonl");
    const cachePath = join(base, "cache", "hints.json");
    const line = (cwd: string) => `${JSON.stringify({ cwd, message: "private words" })}\n`;
    const collect = () => collectUserLevelProjectRootHints({ home: base, cachePath });
    const rewriteCache = (change: (hint: { readAt: number }) => void) => {
      const cache = JSON.parse(readFileSync(cachePath, "utf8"));
      for (const hint of Object.values(cache.sessions)) change(hint as { readAt: number });
      writeFileSync(cachePath, JSON.stringify(cache), "utf8");
    };
    return { base, cachePath, collect, line, project, rewriteCache, session };
  }

  test("an unchanged transcript is not read again, and a changed one is", async () => {
    const { collect, line, project, session } = fixture();
    const first = project("first");
    const other = project("other");
    const written = new Date(1_800_000_000_000);
    writeFileSync(session, line(first), "utf8");
    utimesSync(session, written, written);
    expect(await collect()).toEqual([first]);

    // Same size and time: only a second read of the transcript could see this.
    writeFileSync(session, line(other), "utf8");
    utimesSync(session, written, written);
    expect(await collect()).toEqual([first]);

    appendFileSync(session, line(first));
    expect(await collect()).toEqual([first, other].sort());
  });

  test("appending past the line window keeps the hints without another read", async () => {
    const { collect, line, project, session } = fixture();
    const first = project("first");
    const late = project("late");
    writeFileSync(session, line(first).repeat(400), "utf8");
    expect(await collect()).toEqual([first]);
    appendFileSync(session, line(late));
    expect(await collect()).toEqual([first]);
    expect(await collectUserLevelProjectRootHints({ home: join(session, "..", "..", "..", "..") })).toEqual([first]);
  });

  test("a project deleted since is dropped, and one created since appears once the entry expires", async () => {
    const { base, collect, line, project, rewriteCache, session } = fixture();
    const first = project("first");
    writeFileSync(session, line(first) + line(join(base, "created-later")), "utf8");
    expect(await collect()).toEqual([first]);

    const later = project("created-later");
    rmSync(first, { recursive: true });
    expect(await collect()).toEqual([]);
    rewriteCache((hint) => { hint.readAt -= 16 * 60_000; });
    expect(await collect()).toEqual([later]);
  });

  test("the cache holds project roots only, for this user only, and a broken one is replaced", async () => {
    const { cachePath, collect, line, project, session } = fixture();
    const first = project("first");
    writeFileSync(session, line(first), "utf8");
    await collect();
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    expect(readFileSync(cachePath, "utf8")).not.toContain("private words");

    for (const broken of ["{", "null", JSON.stringify({ version: 1, sessions: { [session]: { roots: "no" } } })]) {
      writeFileSync(cachePath, broken, "utf8");
      expect(await collect()).toEqual([first]);
      expect(Object.keys(JSON.parse(readFileSync(cachePath, "utf8")).sessions)).toEqual([session]);
    }
  });
});

describe("loadResolvedRelayAgents + user hints", () => {
  test("merges Claude projects slug into inventory when outside workspace roots", async () => {
    const originalHome = process.env.HOME;
    const originalSkip = process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
    const base = join(tmpdir(), `lrrah_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    hintTestDirs.add(base);
    process.env.HOME = base;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(base, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(base, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(base, ".openscout", "relay");
    process.env.OPENSCOUT_NODE_QUALIFIER = "test-node";
    delete process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;

    try {
      const onlyWorkspace = join(base, "w");
      const hintedRepo = join(base, "hinted_sidecar");
      mkdirSync(onlyWorkspace, { recursive: true });
      mkdirSync(join(hintedRepo, ".git"), { recursive: true });
      writeFileSync(join(hintedRepo, "CLAUDE.md"), "# sidecar\n", "utf8");

      const slug = encodeClaudeProjectsSlug(hintedRepo);
      mkdirSync(join(base, ".claude", "projects", slug), { recursive: true });

      await writeOpenScoutSettings({
        discovery: {
          workspaceRoots: [onlyWorkspace],
          includeCurrentRepo: false,
        },
      });

      const cachePath = join(process.env.OPENSCOUT_SUPPORT_DIRECTORY!, "catalog", "project-root-hints.json");
      mkdirSync(join(base, ".claude", "projects", "sessions"), { recursive: true });
      writeFileSync(join(base, ".claude", "projects", "sessions", "s.jsonl"), `${JSON.stringify({ cwd: hintedRepo })}\n`, "utf8");
      const inspected = await loadResolvedRelayAgents({ userLevelHintsHome: base, readOnly: true });
      expect(existsSync(cachePath)).toBe(false);

      const setup = await loadResolvedRelayAgents({ userLevelHintsHome: base });
      expect(existsSync(cachePath)).toBe(true);
      expect(inspected.projectInventory).toEqual(setup.projectInventory);
      expect(setup.projectInventory.some((p) => resolve(p.projectRoot) === resolve(hintedRepo))).toBe(true);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      delete process.env.OPENSCOUT_CONTROL_HOME;
      delete process.env.OPENSCOUT_RELAY_HUB;
      delete process.env.OPENSCOUT_NODE_QUALIFIER;
      if (originalSkip === undefined) {
        delete process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
      } else {
        process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = originalSkip;
      }
    }
  });
});
