import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";
import { acpPermissionPresentation, acpPermissionTool } from "./acp-permission-tool.js";

const root = "/work/project";
const show = (call: Parameters<typeof acpPermissionPresentation>[2]) =>
  acpPermissionPresentation(root, "Reviewer", call);

test("the file card and sealed summary name the same relative file without content", () => {
  for (const [kind, title, action, tool] of [
    ["read", "view_file", "Read a file", "file read"],
    ["edit", "edit_file", "Edit a file", "file edit"],
    ["delete", "delete_file", "Delete a file", "file deletion"],
  ]) {
    const shown = show({ title, kind, offersAllowOnce: true,
      rawInput: { TargetFile: root + "/src/a.ts", content: "private draft" },
      locations: [{ path: "src/a.ts" }] });
    expect(shown).toEqual({
      display: { action, target: "src/a.ts" },
      view: { view: "turn.approve.tool", tool, summary: "Reviewer · src/a.ts" },
    });
  }
});

test("display hints never become a supervisor decision or imply a read", async () => {
  const call = { title: "File src/a.ts", offersAllowOnce: true };
  expect(show(call).display).toMatchObject({ action: "File access", target: "src/a.ts" });
  expect(await acpPermissionTool(root, call)).toBeUndefined();
  for (const kind of [undefined, "edit"]) {
    expect(show({ kind, title: "view_file", offersAllowOnce: true, locations: [{ path: "src/a.ts" }] })
      .display?.action).toBe("File access");
  }
});

test("an ambiguous or malformed path never becomes a single target", () => {
  for (const locations of [
    [{ path: "src/b.ts" }], [{ path: "src/a.ts\nRun a command" }], [{ path: "a".repeat(601) }],
    [{ path: "https://example.invalid/file" }], [{}], "bad list",
  ]) {
    const result = show({ title: "File src/a.ts", offersAllowOnce: true, locations });
    expect(result.display?.target).toBeUndefined();
    expect(result.display?.note).toContain("single file");
    expect(JSON.stringify(result)).not.toContain("src/a.ts");
  }
});

test("pushes omit raw command arguments and redact known secrets in paths", () => {
  const marker = "example-private-value";
  try {
    registerSecretValue(marker);
    const path = show({ kind: "read", offersAllowOnce: true, rawInput: { path: "src/" + marker } });
    expect(path.display?.target).toBe("src/[redacted]");
    expect(JSON.stringify(path)).not.toContain(marker);
    const command = show({ kind: "execute", title: "Run something", offersAllowOnce: true,
      rawInput: { CommandLine: "some-command --private" } });
    expect(command.view).toEqual({ view: "turn.approve.tool", tool: "command execution", summary: "Reviewer" });
  } finally {
    resetSecretRegistryForTests();
  }
});

test("maps structured File titles and new in-project file writes while blocking symlinks and mismatches", async () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-tool-")));
  try {
    const project = join(tempRoot, "project");
    const outside = join(tempRoot, "outside");
    mkdirSync(join(project, "design"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const existing = join(project, "design", "existing.md");
    writeFileSync(existing, "# Existing\n");
    const danglingLink = join(project, "design", "dangling.md");
    symlinkSync(join(outside, "missing-secret.md"), danglingLink);
    const dirLink = join(project, "linked-dir");
    symlinkSync(outside, dirLink);

    // Antigravity ACP "File <relPath>" with structured kind + matching location maps cleanly.
    expect(await acpPermissionTool(project, {
      title: "File design/existing.md",
      kind: "edit",
      rawInput: { path: existing },
      locations: [{ path: existing }],
      offersAllowOnce: true,
    })).toEqual({
      projectRoot: project,
      toolName: "write_file",
      toolInput: { Path: existing },
    });

    // Creating a brand-new file (even under a not-yet-created subdirectory) inside projectRoot maps cleanly for edits.
    const newFile = join(project, "design", "sub", "mcp-client.md");
    expect(await acpPermissionTool(project, {
      title: "write_file",
      kind: "edit",
      rawInput: { Path: newFile },
      locations: [{ path: newFile }],
      offersAllowOnce: true,
    })).toEqual({
      projectRoot: project,
      toolName: "write_file",
      toolInput: { Path: newFile },
    });
    expect(await acpPermissionTool(project, {
      title: "File design/sub/mcp-client.md",
      kind: "edit",
      locations: [{ path: newFile }],
      offersAllowOnce: true,
    })).toEqual({
      projectRoot: project,
      toolName: "write_file",
      toolInput: { Path: newFile },
    });

    // Kimi/Claude "Read" tool name with kind "read" maps cleanly.
    expect(await acpPermissionTool(project, {
      title: "Read",
      kind: "read",
      rawInput: { path: existing },
      offersAllowOnce: true,
    })).toEqual({
      projectRoot: project,
      toolName: "read",
      toolInput: { Path: existing },
    });

    // Reads of non-existent files still escalate.
    expect(await acpPermissionTool(project, {
      title: "read_file",
      kind: "read",
      rawInput: { Path: newFile },
      offersAllowOnce: true,
    })).toBeUndefined();

    // Dangling symlinks, symlinked parent directories, and mismatched File titles never map.
    expect(await acpPermissionTool(project, {
      title: "write_file",
      kind: "edit",
      rawInput: { Path: danglingLink },
      offersAllowOnce: true,
    })).toBeUndefined();
    expect(await acpPermissionTool(project, {
      title: "write_file",
      kind: "edit",
      rawInput: { Path: join(dirLink, "new.md") },
      offersAllowOnce: true,
    })).toBeUndefined();
    expect(await acpPermissionTool(project, {
      title: "File design/other.md",
      kind: "edit",
      locations: [{ path: existing }],
      offersAllowOnce: true,
    })).toBeUndefined();
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
