import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ScoutCliError } from "./errors.ts";

export function readRunContract(cwd: string, value: string): unknown {
  try {
    return JSON.parse(value.trimStart().startsWith("{") ? value : readFileSync(resolve(cwd, value), "utf8"));
  } catch (error) {
    throw new ScoutCliError(`--run-contract expects a JSON object or file: ${String(error)}`);
  }
}
