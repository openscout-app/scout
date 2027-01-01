/** Turns a watcher setup into something that can run: a project, a seat that can only read, and its instructions. */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  WATCH_LIMITS,
  parseWatchAttachment,
  resolveWatchSetup,
  type ScoutRoleAssignment,
  type ScoutRoleAssignmentScope,
  type WatchBinding,
  type WatchInstructions,
} from "@openscout/protocol";

import { loadCrewState, resolveCrewRoleForAsk, type CrewReachabilityChecker, type LoadedCrewState } from "./crew.js";
import { READ_ONLY_SESSION_HARNESSES } from "./harness-adapter/read-only-session.js";
import { registeredSkill } from "./skills.js";
import { canonicalPath, isInside } from "./watch-paths.js";

export class WatchSetupError extends Error {
  readonly code = "invalid_watch";
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = "WatchSetupError";
  }
}

const INSTRUCTION_BYTES_MAX = 64 * 1024;

export async function readWatchInstructions(
  projectRoot: string,
  instructions: WatchInstructions | undefined,
  home = homedir(),
): Promise<string | null> {
  if (!instructions) return null;
  if (typeof instructions === "string") return instructions;
  let path: string;
  if ("file" in instructions) {
    path = canonicalPath(join(projectRoot, instructions.file));
    if (!isInside(canonicalPath(projectRoot), path)) throw new WatchSetupError(`instructions file ${instructions.file} is outside the project`);
  } else {
    try {
      path = (await registeredSkill(home, instructions.skill)).path;
    } catch (error) {
      throw new WatchSetupError(error instanceof Error ? error.message : String(error));
    }
  }
  const label = "file" in instructions ? `instructions file ${instructions.file}` : `skill ${instructions.skill}`;
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) throw new WatchSetupError(`${label} was not found`);
  if (file.size > INSTRUCTION_BYTES_MAX) throw new WatchSetupError(`${label} is over ${INSTRUCTION_BYTES_MAX / 1024} KB`);
  const text = (await readFile(path, "utf8")).trim();
  if (!text) throw new WatchSetupError(`${label} is empty`);
  return text.length > WATCH_LIMITS.instructionsMaxChars
    ? `${text.slice(0, WATCH_LIMITS.instructionsMaxChars)}\n[The rest of the ${label} is not shown.]` : text;
}

/** Resolve a request against the project's crew. Reads only; nothing is attached. */
export async function bindWatch(input: {
  request: unknown;
  scope: ScoutRoleAssignmentScope["kind"];
  projectRoot: string;
  state?: LoadedCrewState;
  checker?: CrewReachabilityChecker;
}): Promise<WatchBinding> {
  if (input.scope === "agent") throw new WatchSetupError("a watcher needs a mission or a project");
  const parsed = parseWatchAttachment(input.request);
  if (!parsed.ok) throw new WatchSetupError(`watch: ${parsed.errors.join("; ")}`);
  const projectRoot = canonicalPath(input.projectRoot);
  if (!(await stat(projectRoot).catch(() => null))?.isDirectory()) {
    throw new WatchSetupError(`watch: ${input.projectRoot} is not a folder on this machine`);
  }
  const state = input.state ?? loadCrewState({ projectRoot });
  const setupIssue = state.issues.find((entry) => entry.code === "invalid_setup" && entry.setup === parsed.attachment.setup);
  if (setupIssue) {
    throw new WatchSetupError(`watch: ${setupIssue.message}`);
  }
  const resolved = resolveWatchSetup(parsed.attachment, state.setups);
  if (!resolved.ok) {
    const issue = state.issues.find((entry) => entry.setup === parsed.attachment.setup);
    throw new WatchSetupError(issue ? `watch: ${issue.message}` : `watch: ${resolved.error}`);
  }
  const { watch } = resolved;
  const seat = await resolveCrewRoleForAsk(watch.seat, { state, ...(input.checker ? { checker: input.checker } : {}) });
  if (!seat.ok) throw new WatchSetupError(`watch: ${seat.error}`);
  if (seat.selectedHost) {
    throw new WatchSetupError(`watch: seat "${watch.seat}" runs on ${seat.selectedHost}, but a watcher reads this machine's checkouts. Set a local runtime with: scout crew set ${watch.seat} <runtime>`);
  }
  if (!READ_ONLY_SESSION_HARNESSES.includes(seat.selectedSpec.harness)) {
    throw new WatchSetupError(`watch: Scout cannot start ${seat.selectedSpec.harness} read-only. Set seat "${watch.seat}" to a ${READ_ONLY_SESSION_HARNESSES.join(" or ")} runtime.`);
  }
  await readWatchInstructions(projectRoot, watch.instructions);
  return {
    ...watch,
    projectRoot,
    // A mission is work an operator started. A project watcher runs unattended.
    executionMode: watch.executionMode ?? (input.scope === "mission" ? "work" : "workload"),
    runtime: seat.selectedRuntime,
  };
}

/** The setup kept on the assignment when it was attached. */
export function watchBindingOf(assignment: Pick<ScoutRoleAssignment, "metadata">): WatchBinding | null {
  const watch = assignment.metadata?.watch as WatchBinding | undefined;
  return watch && typeof watch === "object" && typeof watch.everyMs === "number" && typeof watch.projectRoot === "string" ? watch : null;
}

/** Who holds the role when no agent is named. Each look runs in its own session. */
export function watchHolderId(setup: string): string {
  return `watcher:${setup}`;
}
