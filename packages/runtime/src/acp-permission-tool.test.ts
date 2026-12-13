import { expect, test } from "bun:test";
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
