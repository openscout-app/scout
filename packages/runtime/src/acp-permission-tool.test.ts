import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";
import { acpPermissionDescription, acpPermissionPresentation, acpPermissionTool } from "./acp-permission-tool.js";
import type { ContinuationPolicyFile } from "./continuation/grants.js";
import { decideNativeToolSupervisor } from "./permission-supervisor.js";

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

test("a card names a file outside the workspace once, from `~/` or in full, and says it is outside", () => {
  const other = "/work/other/packages/cli/src/mcp/instructions.ts";
  const outside = show({ kind: "read", title: "File packages/cli/src/mcp/instructions.ts", offersAllowOnce: true,
    rawInput: { Path: other }, locations: [{ path: other }] });
  expect(outside).toEqual({
    display: { action: "Read a file", target: other, note: "The file is outside the workspace." },
    view: { view: "turn.approve.tool", tool: "file read", summary: `Reviewer · ${other} (outside the workspace)` },
  });
  const home = show({ kind: "read", offersAllowOnce: true,
    rawInput: { Path: "~/dev/other/a.ts" }, locations: [{ path: join(homedir(), "dev", "other", "a.ts") }] });
  expect(home.display).toMatchObject({ action: "Read a file", target: "~/dev/other/a.ts" });
  expect(acpPermissionDescription(home.display, { act: "notify", reason: "file path leaves the granted project", risk: "unknown", grant: "x" }))
    .toBe("Read a file: ~/dev/other/a.ts\nThe file is outside the workspace.\nWhy Scout asks: file path leaves the granted project.");
  // Without an operation, the card still says where the file is.
  expect(show({ title: "File packages/a.ts", offersAllowOnce: true, locations: [{ path: "/work/other/packages/a.ts" }] }).display)
    .toEqual({ action: "File access", target: "/work/other/packages/a.ts",
      note: "Reviewer didn’t specify the file operation. The file is outside the workspace." });
  expect(acpPermissionDescription(show({ kind: "read", offersAllowOnce: true, locations: [{ path: "src/b.ts" }, { path: "src/c.ts" }] }).display))
    .toBeUndefined();
});

test("outside paths that disagree, climb, or name another user never become a target", () => {
  for (const call of [
    { title: "File packages/y.ts", locations: [{ path: "/work/other/packages/x.ts" }] },
    { title: "File x.ts", locations: [{ path: "/work/project/src/x.ts" }] },
    { rawInput: { Path: "/work/other/x.ts" }, locations: [{ path: "/work/another/x.ts" }] },
    { rawInput: { Path: "~/x.ts" }, locations: [{ path: "/work/other/x.ts" }] },
    { locations: [{ path: "/work/other/../project/x.ts" }] },
    { locations: [{ path: "~someone/x.ts" }] },
    { locations: [{ path: "file:///work/other/x.ts" }] },
  ]) {
    const result = show({ kind: "read", offersAllowOnce: true, ...call });
    expect(result.display?.target, JSON.stringify(call)).toBeUndefined();
    expect(result.display?.note).toContain("single file");
    expect(JSON.stringify(result)).not.toContain("x.ts");
  }
});

test("a structured read outside the project reaches the supervisor; edits, writes and commands do not", async () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-outside-")));
  try {
    const project = join(tempRoot, "project");
    const sibling = join(tempRoot, "sibling");
    const file = join(sibling, "packages", "cli", "src", "mcp", "instructions.ts");
    mkdirSync(join(sibling, "packages", "cli", "src", "mcp"), { recursive: true });
    mkdirSync(join(sibling, ".ssh"), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(file, "export {};\n");
    writeFileSync(join(sibling, ".env"), "TOKEN=x\n");
    writeFileSync(join(sibling, ".ssh", "id_rsa"), "key\n");
    // Harmless-looking aliases of a secret: a leaf link, and a linked ancestor.
    symlinkSync(join(sibling, ".ssh", "id_rsa"), join(tempRoot, "harmless.txt"));
    symlinkSync(join(sibling, ".ssh"), join(tempRoot, "notes"));
    symlinkSync(join(sibling, ".env"), join(project, "settings.txt"));

    const read = (path: string, extra: Record<string, unknown> = {}) => acpPermissionTool(project, {
      kind: "read", offersAllowOnce: true, rawInput: { Path: path }, locations: [{ path }], ...extra,
    });
    const tool = await read(file, { title: "File packages/cli/src/mcp/instructions.ts" });
    expect(tool).toEqual({ projectRoot: project, toolName: "read_file", toolInput: { Path: file } });

    const workspace: ContinuationPolicyFile = { allowModel: false, grants: [{ scope: "project", path: project, level: "workspace" }] };
    const turbo: ContinuationPolicyFile = { ...workspace, defaultMode: "auto" };
    expect(decideNativeToolSupervisor(tool!, turbo)).toMatchObject({ act: "continue" });
    expect(decideNativeToolSupervisor(tool!, { ...workspace, permissions: { allow: [`Read(/${sibling}/**)`] } }))
      .toMatchObject({ act: "continue", list: "allow" });
    expect(decideNativeToolSupervisor(tool!, workspace)).toMatchObject({ act: "notify", reason: "file path leaves the granted project" });

    // A secret maps by its own path, so the supervisor's guards see it and never pass it.
    for (const secret of [join(sibling, ".env"), join(sibling, ".ssh", "id_rsa")]) {
      const mapped = await read(secret);
      expect(mapped?.toolInput, secret).toEqual({ Path: secret });
      expect(decideNativeToolSupervisor(mapped!, turbo).act, secret).not.toBe("continue");
      expect(decideNativeToolSupervisor(mapped!, turbo).risk, secret).toBe("secrets");
    }
    // An alias of a secret, inside or outside the project, goes to the operator unmapped.
    for (const alias of [join(tempRoot, "harmless.txt"), join(tempRoot, "notes", "id_rsa"), join(project, "settings.txt")]) {
      expect(await read(alias), alias).toBeUndefined();
    }
    // Missing files, folders, and disagreeing or climbing paths never map.
    expect(await read(join(sibling, "missing.ts"))).toBeUndefined();
    expect(await read(sibling)).toBeUndefined();
    expect(await read(file, { title: "File packages/cli/src/other.ts" })).toBeUndefined();
    expect(await read(file, { title: "File ../sibling/packages/cli/src/mcp/instructions.ts" })).toBeUndefined();
    expect(await read(file, { locations: [{ path: join(sibling, ".env") }] })).toBeUndefined();
    expect(await read(`${project}/../sibling/packages/cli/src/mcp/instructions.ts`)).toBeUndefined();
    expect(await read(`file://${file}`)).toBeUndefined();
    // A title never chooses the target.
    expect(await acpPermissionTool(project, { kind: "read", title: `File ${file}`, offersAllowOnce: true })).toBeUndefined();

    // Writes, edits and commands stay inside the project.
    for (const call of [
      { kind: "edit", title: "edit_file", rawInput: { Path: file } },
      { kind: "edit", title: "write_file", rawInput: { Path: join(sibling, "new.ts") } },
      { kind: "edit", title: "File packages/cli/src/mcp/instructions.ts", locations: [{ path: file }] },
      { kind: "execute", title: "run_command", rawInput: { CommandLine: "cat instructions.ts", Cwd: sibling } },
      { kind: "execute", title: "run_command", rawInput: { CommandLine: "cat instructions.ts" }, locations: [{ path: file }] },
      { kind: "read", rawInput: { Path: file, Cwd: sibling } },
    ]) expect(await acpPermissionTool(project, { offersAllowOnce: true, ...call }), JSON.stringify(call)).toBeUndefined();
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("`~/` agrees with the expanded home path for reads only", async () => {
  // The home folder is read once per process, so this runs with its own.
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-home-")));
  try {
    const home = join(tempRoot, "home");
    const project = join(home, "dev", "app");
    const file = join(home, "dev", "lib", "packages", "cli", "src", "mcp", "instructions.ts");
    mkdirSync(join(home, "dev", "lib", "packages", "cli", "src", "mcp"), { recursive: true });
    mkdirSync(join(home, ".ssh"), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(file, "export {};\n");
    writeFileSync(join(home, ".ssh", "id_rsa"), "key\n");
    symlinkSync(join(home, ".ssh", "id_rsa"), join(home, "dev", "notes.txt"));
    const script = join(tempRoot, "probe.ts");
    writeFileSync(script, `
      const { acpPermissionPresentation, acpPermissionTool } = await import(${JSON.stringify(join(import.meta.dir, "acp-permission-tool.ts"))});
      const { decideNativeToolSupervisor } = await import(${JSON.stringify(join(import.meta.dir, "permission-supervisor.ts"))});
      const { join } = await import("node:path");
      const [project, file] = process.argv.slice(2);
      const call = (kind, path, extra = {}) => ({ kind, offersAllowOnce: true, rawInput: { Path: path }, locations: [{ path: extra.location ?? path }], ...extra });
      const turbo = { allowModel: false, defaultMode: "auto", grants: [{ scope: "project", path: project, level: "workspace" }] };
      const read = call("read", "~/dev/lib/packages/cli/src/mcp/instructions.ts", { location: file, title: "File packages/cli/src/mcp/instructions.ts" });
      const readTildeTitle = call("read", "~/dev/lib/packages/cli/src/mcp/instructions.ts", { location: file, title: "File ~/dev/lib/packages/cli/src/mcp/instructions.ts" });
      const tool = await acpPermissionTool(project, read);
      const toolTildeTitle = await acpPermissionTool(project, readTildeTitle);
      const secret = await acpPermissionTool(project, call("read", "~/.ssh/id_rsa"));
      console.log(JSON.stringify({
        tool, toolTildeTitle, shown: acpPermissionPresentation(project, "Antigravity", read),
        shownTildeTitle: acpPermissionPresentation(project, "Antigravity", readTildeTitle),
        turbo: tool && decideNativeToolSupervisor(tool, turbo).act,
        secret: secret && decideNativeToolSupervisor(secret, turbo),
        alias: await acpPermissionTool(project, call("read", "~/dev/notes.txt")) ?? null,
        edit: await acpPermissionTool(project, call("edit", "~/dev/app/new.ts", { location: join(project, "new.ts") })) ?? null,
        editTildeTitle: await acpPermissionTool(project, call("edit", join(project, "new.ts"), { title: "File ~/dev/app/new.ts" })) ?? null,
        mismatch: await acpPermissionTool(project, call("read", "~/dev/lib/x.ts", { location: file })) ?? null,
        mismatchTildeTitle: await acpPermissionTool(project, call("read", "~/dev/lib/packages/cli/src/mcp/instructions.ts", { location: file, title: "File ~/dev/lib/other.ts" })) ?? null,
      }));
    `);
    const child = Bun.spawn([process.execPath, script, project, file], {
      cwd: tempRoot, env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    let out: string, err: string, code: number;
    try {
      [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    } finally {
      child.kill();
      await child.exited;
    }
    expect(err).toBe("");
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.tool).toEqual({ projectRoot: project, toolName: "read_file", toolInput: { Path: file } });
    expect(result.toolTildeTitle).toEqual({ projectRoot: project, toolName: "read_file", toolInput: { Path: file } });
    expect(result.shown).toEqual({
      display: { action: "Read a file", target: "~/dev/lib/packages/cli/src/mcp/instructions.ts", note: "The file is outside the workspace." },
      view: { view: "turn.approve.tool", tool: "file read",
        summary: "Antigravity · ~/dev/lib/packages/cli/src/mcp/instructions.ts (outside the workspace)" },
    });
    expect(result.shownTildeTitle).toEqual(result.shown);
    expect(result.turbo).toBe("continue");
    expect(result.secret).toMatchObject({ act: "notify", risk: "secrets" });
    expect(result.alias).toBeNull();
    expect(result.edit).toBeNull();
    expect(result.editTildeTitle).toBeNull();
    expect(result.mismatch).toBeNull();
    expect(result.mismatchTildeTitle).toBeNull();
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
