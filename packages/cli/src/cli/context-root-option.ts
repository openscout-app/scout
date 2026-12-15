import { resolve } from "node:path";
import { ScoutCliError } from "./errors.ts";

export type ContextRootOptions = {
  currentDirectory: string;
  args: string[];
};

export function parseContextRootPrefix(
  args: string[],
  defaultCurrentDirectory: string,
): ContextRootOptions {
  let currentDirectory = defaultCurrentDirectory;
  const rest: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const current = args[index] ?? "";
    if (current === "--") {
      rest.push(...args.slice(index));
      break;
    }
    if (current === "--context-root" || current.startsWith("--context-root=")) {
      let value: string;
      let nextIndex: number;
      if (current === "--context-root") {
        const next = args[index + 1];
        if (!next) {
          throw new ScoutCliError("missing value for --context-root");
        }
        value = next;
        nextIndex = index + 1;
      } else {
        value = current.slice("--context-root=".length);
        nextIndex = index;
      }
      currentDirectory = resolve(value);
      index = nextIndex;
      continue;
    }
    rest.push(current);
  }

  return { currentDirectory, args: rest };
}

export function parseContextRootCommandOptions(
  commandName: string,
  args: string[],
  defaultCurrentDirectory: string,
): ContextRootOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  if (parsed.args.length > 0) {
    throw new ScoutCliError(`unexpected arguments for ${commandName}: ${args.join(" ")}`);
  }
  return parsed;
}
