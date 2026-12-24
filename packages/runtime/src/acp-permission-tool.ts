import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { LocalAgentPermissionRequest } from "@openscout/agent-sessions/local";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { ManagedPermissionPrompt } from "./managed-permission.js";
import type { decideNativeToolSupervisor, PermissionSupervisorVerdict } from "./permission-supervisor.js";

const fileTools = new Map([
  ["read", "read"], ["read_file", "read"], ["view_file", "read"],
  ["edit_file", "edit"], ["write_file", "edit"],
  ["edit", "edit"], ["write", "edit"], ["multiedit", "edit"],
]);
const commandTools = new Set(["run_command", "bash", "shell_exec"]);
const pathFields = ["Path", "file_path", "TargetFile", "path", "filePath"];
const cwdFields = ["Cwd", "cwd", "workdir", "WorkingDirectory", "workingDirectory", "working_directory"];
const namedFileTitlePattern = /^File ((?:~\/)?[\p{L}\p{N}_./@+\[\]()-]+)$/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function fieldsFrom(input: Record<string, unknown>, keys: string[]): unknown[] {
  return keys.filter(key => Object.hasOwn(input, key)).map(key => input[key]);
}

/** A path a call names, resolved from the project root. A leading `~/` names the home folder, for a read only. */
function candidatePath(root: string, path: string, read: boolean): string | undefined {
  if (!path.trim() || path !== path.trim() || /^\w+:/u.test(path)) return;
  const home = read && path.startsWith("~/") ? homedir() : undefined;
  const rest = home !== undefined ? path.slice(2) : path;
  if (home !== undefined && (!isAbsolute(home) || resolve(home) === resolve(sep))) return;
  if (/[\x00-\x1f~\\]/u.test(rest) || rest.split(sep).includes("..")) return;
  return home !== undefined ? join(home, rest) : resolve(root, rest);
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Whether a `File <path>` title names `target`. Adapters write it from the
 * project root, or, for a file in another repository, from that repository's
 * root, so for a target outside the project it may be the target's trailing
 * segments. A title never chooses the target: it can only fail to agree.
 */
function titleNames(root: string, title: string, target: string, read: boolean): boolean {
  if (title.startsWith("~/")) {
    return read && candidatePath(root, title, true) === target;
  }
  const segments = title.split("/");
  if (segments.includes("..")) return false;
  if (resolve(root, title) === target) return true;
  return !insideRoot(root, target) && segments.every(segment => segment && segment !== ".")
    && target.endsWith(`${sep}${title}`);
}

async function singleProjectPath(
  root: string,
  values: unknown[],
  options: { allowMissingLeaf?: boolean; read?: boolean; title?: string } = {},
): Promise<string | undefined> {
  if (!isAbsolute(root) || values.length === 0) return;
  const resolvedRoot = resolve(root);
  const targets = new Set<string>();
  for (const value of values) {
    const path = typeof value === "string" ? candidatePath(resolvedRoot, value, options.read === true) : undefined;
    if (!path) return;
    targets.add(path);
  }
  if (targets.size !== 1) return;
  const target = targets.values().next().value;
  if (!target) return;
  const outside = !insideRoot(resolvedRoot, target);
  if (outside && !options.read) return;
  if (options.title !== undefined && !titleNames(resolvedRoot, options.title, target, options.read === true)) return;
  try {
    if (await realpath(resolvedRoot) !== resolvedRoot) return;
    if (outside) {
      // A read outside the project names an existing regular file by its
      // canonical path: no symlink at the leaf or in any ancestor. So the path
      // the supervisor's secret and config guards judge is the file the
      // harness reads, and an alias never stands in for a secret.
      const stat = await lstat(target);
      return stat.isFile() && await realpath(target) === target ? target : undefined;
    }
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
    // Only a structured read may name `~/` or a file outside the project.
    // Edits, writes and commands stay inside it.
    const path = await singleProjectPath(projectRoot, structuredValues, {
      allowMissingLeaf: kind === "edit",
      read: kind === "read",
      ...(namedPath !== undefined ? { title: namedPath } : {}),
    });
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

/** A path as a card shows it: from the project root inside it, from `~/` under the home folder, else absolute. */
function shownPath(root: string, target: string): string {
  const rel = relative(root, target);
  if (rel && insideRoot(root, target)) return rel;
  const home = resolve(homedir());
  return isAbsolute(home) && home !== resolve(sep) && target.startsWith(home + sep)
    ? `~/${target.slice(home.length + 1)}`
    : target;
}

/** A path a card may name, made absolute, or undefined when it is malformed. */
function displayCandidate(root: string, path: unknown): string | undefined {
  if (typeof path !== "string" || !path || path !== path.trim() || path.length > 600
    || /[\p{Cc}\p{Cf}\\?#=]/u.test(path) || /^\w+:/u.test(path)) return;
  const home = path.startsWith("~/") ? homedir() : undefined;
  if (path.startsWith("~") && (home === undefined || !isAbsolute(home))) return;
  const rest = home !== undefined ? path.slice(2) : path;
  if (rest.split("/").includes("..")) return;
  return home !== undefined ? join(home, rest) : resolve(root, rest);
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
  const namedPath = namedFileTitlePattern.exec(title)?.[1];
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
  // Keep the push and the card consistent. Never put raw input, file contents,
  // terminal scrollback or a guessed first target in a notification. Every
  // structured path must name the same file, written as `~/…`, absolute or
  // from the root; a title may only agree with it.
  const resolvedRoot = resolve(root);
  const targets = new Set(paths.map(path => displayCandidate(resolvedRoot, path)));
  let target: string | undefined = targets.size === 1 ? targets.values().next().value : undefined;
  if (namedPath !== undefined) {
    if (paths.length === 0) target = displayCandidate(resolvedRoot, namedPath);
    else if (target !== undefined && !titleNames(resolvedRoot, namedPath, target, true)) target = undefined;
  }
  const outside = target !== undefined && !insideRoot(resolvedRoot, target);
  const shown = target !== undefined ? redactSecrets(shownPath(resolvedRoot, target)) : undefined;
  // A conflicting tool name or a title alone cannot establish a verb.
  const operation = fileKind && fileKind !== kind ? undefined : kind;
  const [action, tool] = operation === "read" ? ["Read a file", "file read"]
    : operation === "edit" ? ["Edit a file", "file edit"]
    : operation === "delete" ? ["Delete a file", "file deletion"]
    : ["File access", "file access"];
  const notes = !shown ? [`${label} didn’t identify a single file.`]
    : [
      ...(action === "File access" ? [`${label} didn’t specify the file operation.`] : []),
      ...(outside ? ["The file is outside the workspace."] : []),
    ];
  const note = notes.length ? notes.join(" ") : undefined;
  const summary = shown ? `${label} · ${shown}${outside ? " (outside the workspace)" : ""}` : note;
  return {
    display: { action, ...(shown ? { target: shown } : {}), ...(note ? { note } : {}) },
    view: { view: "turn.approve.tool", tool, summary },
  };
}

/**
 * The prompt text for a file call the card names: the operation, the file,
 * whether it is outside the workspace, and why the supervisor asks. Undefined
 * when the card names no single file.
 */
export function acpPermissionDescription(
  display: ManagedPermissionPrompt["display"],
  verdict?: PermissionSupervisorVerdict | null,
): string | undefined {
  if (!display?.target) return;
  const lines = [`${display.action}: ${display.target}`];
  if (display.note) lines.push(display.note);
  if (verdict?.act === "notify" && verdict.reason) lines.push(`Why Scout asks: ${verdict.reason}.`);
  return lines.join("\n");
}
