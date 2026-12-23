import { readFile } from "node:fs/promises";
import {
  fieldNameToFlag,
  unwrapZodSchema,
  type OperationCliOption,
  type OperationDefinition,
} from "@openscout/runtime/operations";
import { ScoutCliError } from "./errors.ts";
import { buildOperationRequestUrl } from "../lib/operation-request-url.ts";

export interface ParsedOperationCliArgs {
  readonly help: boolean;
  readonly inputFile?: string;
  readonly input: Record<string, unknown>;
}

function coerceCliScalar(raw: string, schema: any, cliOpt?: OperationCliOption): unknown {
  if (cliOpt?.json) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new ScoutCliError(`Invalid JSON value: ${raw}`);
    }
  }
  const { inner } = unwrapZodSchema(schema);
  const type = inner?.def?.type ?? inner?._def?.type;
  if (type === "number") {
    if (!/^-?\d+(?:\.\d+)?$/.test(raw.trim())) {
      throw new ScoutCliError(`Expected a number, got "${raw}".`);
    }
    return Number(raw.trim());
  }
  if (type === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw new ScoutCliError(`Expected true or false, got "${raw}".`);
  }
  if (type === "object" || type === "array") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        throw new ScoutCliError(`Invalid JSON value: ${raw}`);
      }
    }
  }
  return raw;
}

/**
 * Parse CLI arguments directly from an operation's Zod object schema.
 *
 * Automatically exposes `--kebab-case` (and `--camelCase`) flags for every
 * schema property, optional short/alias flags, repeatable array flags,
 * positional arguments, `--input-file <path>`, and `--help`.
 */
export async function parseOperationCliArgs(
  operation: OperationDefinition<any, any>,
  args: readonly string[],
  options: {
    readTextFile?: (path: string) => Promise<string>;
  } = {},
): Promise<ParsedOperationCliArgs> {
  const shape = operation.input.shape as Record<string, any>;
  const cliOptions = operation.cli?.options ?? {};

  const flagToField = new Map<string, string>();
  const positionals = new Map<number, string>();

  for (const field of Object.keys(shape)) {
    const flag = `--${fieldNameToFlag(field)}`;
    flagToField.set(flag, field);
    flagToField.set(`--${field}`, field);
    const hint = cliOptions[field];
    const allAliases = [
      ...(hint?.alias ? [hint.alias] : []),
      ...(hint?.aliases ?? []),
    ];
    for (const alias of allAliases) {
      const normalizedAlias = alias.startsWith("-") ? alias : `--${alias}`;
      flagToField.set(normalizedAlias, field);
    }
    if (hint?.repeatable && flag.endsWith("s") && flag.length > 4) {
      flagToField.set(flag.slice(0, -1), field);
    }
    if (typeof hint?.positional === "number") {
      positionals.set(hint.positional, field);
    }
  }

  let inputFile: string | undefined;
  const collected: Record<string, unknown> = {};
  const positionalValues: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      return { help: true, input: {} };
    }
    if (token === "--input-file" || token === "--file") {
      const next = args[++i];
      if (!next) throw new ScoutCliError(`${token} requires a file path.`);
      inputFile = next;
      continue;
    }
    if (token.startsWith("--no-")) {
      const positive = `--${token.slice("--no-".length)}`;
      const field = flagToField.get(positive);
      if (field) {
        const { inner } = unwrapZodSchema(shape[field]);
        const type = inner?.def?.type ?? inner?._def?.type;
        if (type === "boolean") {
          collected[field] = false;
          continue;
        }
      }
    }

    const eqIndex = token.startsWith("--") ? token.indexOf("=") : -1;
    const flagKey = eqIndex > 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex > 0 ? token.slice(eqIndex + 1) : undefined;
    const field = flagToField.get(flagKey);

    if (field) {
      const fieldSchema = shape[field];
      const { inner } = unwrapZodSchema(fieldSchema);
      const type = inner?.def?.type ?? inner?._def?.type;
      const hint = cliOptions[field];

      if (type === "boolean" && inlineValue === undefined) {
        const peek = args[i + 1];
        if (peek === "true" || peek === "false") {
          collected[field] = peek === "true";
          i++;
        } else {
          collected[field] = true;
        }
        continue;
      }

      const rawValue = inlineValue ?? args[++i];
      if (rawValue === undefined) {
        throw new ScoutCliError(`${flagKey} requires a value.`);
      }

      if (type === "array" || hint?.repeatable) {
        const existing = Array.isArray(collected[field]) ? [...(collected[field] as unknown[])] : [];
        const trimmed = rawValue.trim();
        if (trimmed.startsWith("[")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              existing.push(...parsed);
              collected[field] = existing;
              continue;
            }
          } catch {
            throw new ScoutCliError(`Invalid JSON array for ${flagKey}.`);
          }
        }
        const elementSchema = (inner as any)?.def?.element ?? (inner as any)?._def?.element ?? fieldSchema;
        existing.push(coerceCliScalar(rawValue, elementSchema, hint));
        collected[field] = existing;
      } else {
        collected[field] = coerceCliScalar(rawValue, fieldSchema, hint);
      }
      continue;
    }

    if (token.startsWith("-")) {
      throw new ScoutCliError(`Unknown option "${token}" for \`scout ${operation.cli?.command.join(" ") ?? operation.name}\`. Run with --help for usage.`);
    }

    positionalValues.push(token);
  }

  for (let idx = 0; idx < positionalValues.length; idx++) {
    const field = positionals.get(idx);
    if (!field) {
      throw new ScoutCliError(`Unexpected positional argument "${positionalValues[idx]}". Run with --help for usage.`);
    }
    if (collected[field] === undefined) {
      collected[field] = coerceCliScalar(positionalValues[idx]!, shape[field], cliOptions[field]);
    }
  }

  let filePayload: Record<string, unknown> = {};
  if (inputFile) {
    const readFn = options.readTextFile ?? ((path: string) => readFile(path, "utf8"));
    const text = await readFn(inputFile);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ScoutCliError(`Could not parse JSON in ${inputFile}.`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ScoutCliError(`Input file ${inputFile} must contain a JSON object.`);
    }
    filePayload = parsed as Record<string, unknown>;
  }

  return {
    help: false,
    ...(inputFile ? { inputFile } : {}),
    input: { ...filePayload, ...collected },
  };
}

/** Generate clean CLI `--help` directly from one defined operation. */
export function renderOperationHelp(operation: OperationDefinition<any, any>): string {
  const cmd = operation.cli ? `scout ${operation.cli.command.join(" ")}` : `scout ${operation.name}`;
  const shape = operation.input.shape as Record<string, any>;
  const cliOptions = operation.cli?.options ?? {};

  const positionalEntries = Object.entries(cliOptions)
    .filter(([, opt]) => typeof opt.positional === "number")
    .sort((a, b) => (a[1].positional ?? 0) - (b[1].positional ?? 0));

  const positionalUsage = positionalEntries
    .map(([field, opt]) => {
      const { optional } = unwrapZodSchema(shape[field]);
      const token = opt.valueHint ?? `<${fieldNameToFlag(field)}>`;
      return optional ? `[${token}]` : token;
    })
    .join(" ");

  const lines: string[] = [
    `${operation.title} — ${operation.summary}`,
    "",
    "Usage:",
    `  ${cmd}${positionalUsage ? ` ${positionalUsage}` : ""} [options]`,
    "",
    operation.description,
    "",
    "Options:",
  ];

  for (const [field, fieldSchema] of Object.entries(shape)) {
    const opt = cliOptions[field];
    const { inner, optional, defaultValue, description } = unwrapZodSchema(fieldSchema);
    const type = inner?.def?.type ?? inner?._def?.type;
    const flag = `--${fieldNameToFlag(field)}`;
    const extraAliases = [
      ...(opt?.alias ? [opt.alias] : []),
      ...(opt?.aliases ?? []),
    ];
    const alias = extraAliases.length ? `${extraAliases.join(", ")}, ` : "";
    const valueHint = type === "boolean" ? "" : ` ${opt?.valueHint ?? `<${type ?? "value"}>`}`;
    const meta: string[] = [];
    if (!optional) meta.push("required");
    if (opt?.repeatable || type === "array") meta.push("repeatable");
    if (defaultValue !== undefined) meta.push(`default: ${JSON.stringify(defaultValue)}`);
    const suffix = meta.length ? ` (${meta.join(", ")})` : "";
    lines.push(`  ${alias}${flag}${valueHint}`);
    if (description || suffix) {
      lines.push(`      ${description ?? ""}${suffix}`.trimEnd());
    }
  }

  lines.push("  --input-file <path>");
  lines.push("      Read JSON input payload from a file (CLI flags override file fields)");
  lines.push("  --json");
  lines.push("      Print raw JSON output");

  if (operation.cli?.examples?.length) {
    lines.push("", "Examples:");
    for (const example of operation.cli.examples) {
      lines.push(`  ${example}`);
    }
  }

  lines.push("", `API: ${operation.method} ${operation.path}  ·  MCP: ${operation.mcpName}`);
  return lines.join("\n");
}

export async function invokeOperationViaBroker<T = unknown>(
  operation: OperationDefinition<any, any>,
  rawInput: Record<string, unknown>,
  brokerRequest: (path: string, init?: RequestInit) => Promise<T>,
): Promise<T> {
  const parsed = operation.input.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue: { path: readonly PropertyKey[]; message: string }) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`)
      .join("; ");
    throw new ScoutCliError(`Invalid input for ${operation.name}: ${details}`);
  }
  const requestPath = buildOperationRequestUrl(operation, parsed.data as Record<string, unknown>);
  return operation.method === "GET"
    ? brokerRequest(requestPath, { method: "GET" })
    : brokerRequest(requestPath, {
        method: operation.method,
        body: JSON.stringify(parsed.data),
      });
}
