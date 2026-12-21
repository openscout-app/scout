import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { LocalAgentPermissionRequest } from "@openscout/agent-sessions/local";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { ManagedPermissionPrompt } from "./managed-permission.js";
import type { decideNativeToolSupervisor } from "./permission-supervisor.js";

const fileTools = new Map([
  ["read", "read"], ["read_file", "read"], ["view_file", "read"],
  ["edit_file", "edit"], ["write_file", "edit"],
  ["edit", "edit"], ["write", "edit"], ["multiedit", "edit"],
]);
const commandTools = new Set(["run_command", "bash", "shell_exec"]);
const pathFields = ["Path", "file_path", "TargetFile", "path", "filePath"];
const cwdFields = ["Cwd", "cwd", "workdir", "WorkingDirectory", "workingDirectory", "working_directory"];
const namedFileTitlePattern = /^File ([\p{L}\p{N}_./@+\[\]()-]+)$/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function fieldsFrom(input: Record<string, unknown>, keys: string[]): unknown[] {
  return keys.filter(key => Object.hasOwn(input, key)).map(key => input[key]);
}

async function singleProjectPath(
  root: string,
  values: unknown[],
  options: { allowMissingLeaf?: boolean } = {},
): Promise<string | undefined> {
  if (!isAbsolute(root) || values.length === 0) return;
  const resolvedRoot = resolve(root);
  const targets = new Set<string>();
  for (const path of values) {
    if (typeof path !== "string" || !path.trim() || path !== path.trim()
      || /[\x00-\x1f~\\]/u.test(path) || /^\w+:/u.test(path) || path.split(sep).includes("..")) return;
    targets.add(resolve(resolvedRoot, path));
  }
  if (targets.size !== 1) return;
  const target = targets.values().next().value;
  if (!target) return;
  const rel = relative(resolvedRoot, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
  try {
    if (await realpath(resolvedRoot) !== resolvedRoot) return;
    // Do not allow aliases (including existing or dangling symlinks) or paths
    // whose existing ancestor directories resolve outside the canonical project root.
    let cursor = target;
    let steppedUp = false;
    while (true) {
      try {
        const stat = await lstat(cursor);
        if (stat.isSymbolicLink()) return;
        if (steppedUp && !stat.isDirectory()) return;
        if (await realpath(cursor) === cursor) return target;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!options.allowMissingLeaf || code !== "ENOENT" || cursor === resolvedRoot) return;
        const parent = dirname(cursor);
        if (parent === cursor) return;
        cursor = parent;
        steppedUp = true;
      }
    }
  } catch { /* Unresolved paths go to the operator. */ }
}

/** Translate only structured, unambiguous ACP calls; titles are not parsed as commands or standalone paths. */
export async function acpPermissionTool(
  projectRoot: string,
  call: LocalAgentPermissionRequest["acpToolCall"],
): Promise<Parameters<typeof decideNativeToolSupervisor>[0] | undefined> {
  if (!call?.offersAllowOnce) return;
  if ((call.title != null && typeof call.title !== "string")
    || (call.kind != null && typeof call.kind !== "string")) return;
  const rawTitle = call.title?.trim() ?? "";
  const normalizedTitle = rawTitle.toLowerCase().replaceAll(" ", "_");
  const namedPath = namedFileTitlePattern.exec(rawTitle)?.[1];
  const explicitKind = fileTools.get(normalizedTitle);
  const kind = explicitKind
    ?? ((rawTitle === "" || namedPath !== undefined) && (call.kind === "read" || call.kind === "edit")
      ? call.kind
      : undefined);
  const toolName = explicitKind
    ? normalizedTitle
    : kind === "read"
      ? "read_file"
      : kind === "edit"
        ? "write_file"
        : normalizedTitle;
  const raw = record(call.rawInput);
  if (call.rawInput != null && !raw) return;
  const input = raw ?? {};
  const directories = fieldsFrom(input, cwdFields);
  if (input.BypassSandbox != null && input.BypassSandbox !== false && input.BypassSandbox !== "false") return;
  if (kind) {
    if (call.kind && call.kind !== kind) return;
    if (directories.length && await singleProjectPath(projectRoot, directories) !== resolve(projectRoot)) return;
    const structuredValues = fieldsFrom(input, pathFields);
    if (call.locations != null) {
      if (!Array.isArray(call.locations)) return;
      structuredValues.push(...call.locations.map(location => record(location)?.path));
    }
    if (structuredValues.length === 0) return;
    const values = namedPath !== undefined ? [...structuredValues, namedPath] : structuredValues;
    const path = await singleProjectPath(projectRoot, values, { allowMissingLeaf: kind === "edit" });
    if (path) {
      return {
        projectRoot,
        toolName,
        toolInput: {
          Path: path,
          ...(Object.hasOwn(input, "ArtifactMetadata") ? { ArtifactMetadata: input.ArtifactMetadata } : {}),
        },
      };
    }
  } else if (commandTools.has(toolName) || call.kind === "execute") {
    if (call.kind && call.kind !== "execute") return;
    if (call.locations != null) {
      if (!Array.isArray(call.locations)) return;
      for (const location of call.locations) {
        const locPath = record(location)?.path;
        if (!await singleProjectPath(projectRoot, [locPath])) return;
      }
    }
    const commands = fieldsFrom(input, ["CommandLine", "command"]);
    const command = commands[0];
    if (typeof command !== "string" || !command.trim() || commands.some(value => value !== command)) return;
    const cwd = await singleProjectPath(projectRoot, directories.length ? directories : [projectRoot]);
    if (cwd) return { projectRoot, cwd, toolName: commandTools.has(toolName) ? toolName : "run_command", toolInput: { command } };
  }
}

/** Display only. Never use a title or a display path as input to the supervisor. */
export function acpPermissionPresentation(
  root: string,
  label: string,
  call: LocalAgentPermissionRequest["acpToolCall"],
): Pick<ManagedPermissionPrompt, "display" | "view"> {
  const title = typeof call?.title === "string" ? call.title.trim() : "";
  const name = title.toLowerCase().replaceAll(" ", "_");
  const kind = typeof call?.kind === "string" ? call.kind : "";
  const fileKind = fileTools.get(name);
  // Some adapters only supply "File <path>". This names a target, never
  // whether the operation is a read or a write.
  const namedPath = /^File ([\p{L}\p{N}_./@+\[\]()-]+)$/u.exec(title)?.[1];
  const file = fileKind || namedPath || kind === "read" || kind === "edit" || kind === "delete";
  if (!file || (kind && !["read", "edit", "delete", "other"].includes(kind))) {
    const tool = kind === "execute" ? "command execution" : "tool access";
    return { view: { view: "turn.approve.tool", tool, summary: label } };
  }
  const paths = fieldsFrom(record(call?.rawInput) ?? {}, pathFields);
  if (call?.locations != null) {
    if (Array.isArray(call.locations)) {
      for (const location of call.locations) paths.push(record(location)?.path);
    } else {
      paths.push(undefined);
    }
  }
  if (namedPath) paths.push(namedPath);
  // Keep the push and the card consistent. Never put raw input, file contents,
  // terminal scrollback or a guessed first target in a notification.
  const prefix = root.endsWith(sep) ? root : root + sep;
  let target: string | undefined;
  for (const path of paths) {
    if (typeof path !== "string" || !path || path !== path.trim() || path.length > 600
      || /[\p{Cc}\p{Cf}\\?#=]/u.test(path) || /^\w+:/u.test(path)) {
      target = undefined;
      break;
    }
    const candidate = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (target !== undefined && target !== candidate) {
      target = undefined;
      break;
    }
    target = candidate;
  }
  if (target) target = redactSecrets(target);
  // A conflicting tool name or a title alone cannot establish a verb.
  const operation = fileKind && fileKind !== kind ? undefined : kind;
  const [action, tool] = operation === "read" ? ["Read a file", "file read"]
    : operation === "edit" ? ["Edit a file", "file edit"]
    : operation === "delete" ? ["Delete a file", "file deletion"]
    : ["File access", "file access"];
  const note = !target ? `${label} didn’t identify a single file.`
    : action === "File access" ? `${label} didn’t specify the file operation.` : undefined;
  return {
    display: { action, ...(target ? { target } : {}), ...(note ? { note } : {}) },
    view: { view: "turn.approve.tool", tool, summary: target ? `${label} · ${target}` : note },
  };
}
