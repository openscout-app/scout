import { lstat, readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH, type ScoutTaskCallback } from "@openscout/protocol";

import { ScoutCliError } from "./errors.ts";
import { formatCallerInputError } from "../lib/core/broker/broker-capability.ts";

/** Hard ceiling for MCP `promptFile` brief files (512 KiB). */
export const MAX_MCP_PROMPT_FILE_BYTES = 512 * 1024;

/**
 * `ask --callback <file>`: reads the asker's callback module. The source goes
 * on the wire, because the task may run on another host.
 */
export async function readTaskCallbackFile(filePath: string): Promise<ScoutTaskCallback> {
  // UTF-8 takes at most four bytes per character, so a larger file is too long
  // without reading it.
  const size = await stat(filePath).then((info) => info.size, () => 0);
  const code = size > SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH * 4 ? undefined : await readCliInputFile(filePath, "callback");
  if (code === undefined || code.length > SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH) {
    throw new ScoutCliError(`callback file ${filePath} is over ${SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH} characters`);
  }
  return { code };
}

export async function readCliInputFile(
  filePath: string,
  label: "message" | "prompt" | "callback",
): Promise<string> {
  let body: string;
  try {
    body = await readFile(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ScoutCliError(`could not read ${label} file ${filePath}: ${detail}`);
  }

  const normalized = body.replace(/^\uFEFF/, "");
  if (!normalized.trim()) {
    throw new ScoutCliError(`${label} file is empty: ${filePath}`);
  }
  return normalized;
}

export async function resolvePromptBody(input: {
  message: string;
  promptFile?: string;
}): Promise<string> {
  return input.promptFile
    ? readCliInputFile(input.promptFile, "prompt")
    : input.message;
}

export async function resolveMessageBody(input: {
  message: string;
  messageFile?: string;
}): Promise<string> {
  return input.messageFile
    ? readCliInputFile(input.messageFile, "message")
    : input.message;
}

/**
 * Read a local UTF-8 brief/reply file for MCP `ask` / `reply` (`promptFile`).
 *
 * Unlike repo-contained `attachFiles`, `promptFile` intentionally permits
 * scratch/temp paths (e.g. agent scratch directories or `/tmp`), while
 * requiring an absolute path to a regular non-symlink file within
 * `MAX_MCP_PROMPT_FILE_BYTES` (512 KiB).
 */
export async function readMcpPromptFile(
  filePath: string,
  label: "prompt" | "reply" = "prompt",
  maxBytes = MAX_MCP_PROMPT_FILE_BYTES,
): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new ScoutCliError(formatCallerInputError(`promptFile must be an absolute path to a local UTF-8 file: ${filePath}`));
  }

  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ScoutCliError(formatCallerInputError(`could not read ${label} file ${trimmed}: ${detail}`));
  }

  if (info.isSymbolicLink()) {
    throw new ScoutCliError(formatCallerInputError(`${label} file must be a regular file, not a symlink: ${trimmed}`));
  }
  if (!info.isFile()) {
    throw new ScoutCliError(formatCallerInputError(`${label} file must be a regular file: ${trimmed}`));
  }
  if (info.size > maxBytes) {
    throw new ScoutCliError(
      formatCallerInputError(`${label} file ${trimmed} is ${info.size} bytes (max ${maxBytes} bytes)`),
    );
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readFile(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ScoutCliError(formatCallerInputError(`could not read ${label} file ${trimmed}: ${detail}`));
  }

  if (rawBuffer.byteLength > maxBytes) {
    throw new ScoutCliError(
      formatCallerInputError(`${label} file ${trimmed} is ${rawBuffer.byteLength} bytes (max ${maxBytes} bytes)`),
    );
  }
  if (rawBuffer.includes(0)) {
    throw new ScoutCliError(formatCallerInputError(`${label} file must be UTF-8 text, not binary: ${trimmed}`));
  }

  const normalized = rawBuffer.toString("utf8").replace(/^\uFEFF/, "");
  if (!normalized.trim()) {
    throw new ScoutCliError(formatCallerInputError(`${label} file is empty: ${trimmed}`));
  }
  return normalized;
}

/**
 * Resolve MCP `body` / `promptFile` matching CLI `--prompt-file` mutual-exclusion
 * semantics: callers supply either inline `body` OR `promptFile`, not both.
 */
export async function resolveMcpPromptBody(
  input: {
    body?: string;
    promptFile?: string;
  },
  label: "prompt" | "reply" = "prompt",
): Promise<string> {
  const hasBody = typeof input.body === "string" && input.body.trim().length > 0;
  const hasPromptFile = typeof input.promptFile === "string" && input.promptFile.trim().length > 0;

  if (hasBody && hasPromptFile) {
    throw new ScoutCliError(formatCallerInputError("provide either body or promptFile, not both"));
  }
  if (!hasBody && !hasPromptFile) {
    throw new ScoutCliError(formatCallerInputError(`${label === "reply" ? "reply" : "ask"} requires either body or promptFile`));
  }
  if (hasPromptFile) {
    return readMcpPromptFile(input.promptFile!, label);
  }
  return input.body!;
}
