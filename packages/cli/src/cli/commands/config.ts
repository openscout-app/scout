import {
  createSettingsService,
  defaultProvisionalAgentNamesPath,
  describeProvisionalAgentNamePool,
  findUserConfigField,
  formatProvisionalAgentNamePoolSource,
  formatUserConfigFieldGet,
  formatUserConfigSetMessage,
  formatUserConfigUsageLines,
  listUserConfigFieldIds,
  listUserConfigSummaryLines,
  loadLayeredConfig,
  loadUserConfig,
  operatorCliActor,
  parseUserConfigFieldValue,
  redactLayeredConfigResult,
  resolveProvisionalAgentNamePool,
  saveUserConfig,
  seedProvisionalAgentNamesInUserConfig,
  writeProvisionalAgentNamesFile,
  type LayeredConfigProvenanceEntry,
  type LayeredConfigResult,
} from "@openscout/runtime";
import "./profile-hooks.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";

function stripJsonFlag(args: string[]): { json: boolean; rest: string[] } {
  let json = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    rest.push(arg);
  }
  return { json, rest };
}

function writeConfigOutput<T>(
  context: ScoutCommandContext,
  jsonFlag: boolean,
  value: T,
  renderPlain: (value: T) => string,
): void {
  if (context.output.mode === "json") {
    context.output.writeValue(value, renderPlain);
    return;
  }
  if (jsonFlag) {
    context.output.writeText(JSON.stringify(value, null, 2));
    return;
  }
  context.output.writeText(renderPlain(value));
}

function parseEffectiveProjectFlag(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--project" || arg === "--cwd") {
      const value = args[index + 1]?.trim();
      if (value) return value;
    } else if (arg.startsWith("--project=")) {
      const value = arg.slice("--project=".length).trim();
      if (value) return value;
    } else if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length).trim();
      if (value) return value;
    }
  }
  return undefined;
}

function selectDisplayProvenanceKeys(
  provenance: Record<string, LayeredConfigProvenanceEntry>,
): string[] {
  const keys = Object.keys(provenance).sort();
  return keys.filter((key) => {
    const prefix = `${key}.`;
    return !keys.some((other) => other.startsWith(prefix));
  });
}

export function renderEffectiveLayeredConfig(result: LayeredConfigResult): string {
  const lines: string[] = [
    "Effective configuration:",
    `  projectRoot: ${result.projectRoot ?? "(none)"}`,
    `  global: ${result.files.global ?? "(none)"}${result.files.globalLegacy ? " (legacy fallback)" : ""}`,
    `  project: ${result.files.project ?? "(none)"}`,
    `  project-local: ${result.files.projectLocal ?? "(none)"}`,
    "",
    "Resolved keys:",
  ];

  const displayKeys = selectDisplayProvenanceKeys(result.provenance);
  if (displayKeys.length === 0) {
    lines.push("  (none)");
  } else {
    for (const key of displayKeys) {
      const entry = result.provenance[key]!;
      const sourceDetail = entry.file
        ? ` (${entry.file})`
        : entry.envVar
          ? ` (${entry.envVar})`
          : "";
      const trustTag = entry.trusted === true ? " [trusted]" : "";
      lines.push(`  ${key} = ${JSON.stringify(entry.value)} [${entry.layer}]${trustTag}${sourceDetail}`);
    }
  }

  lines.push("");
  if (result.issues.length === 0) {
    lines.push("Issues: none");
  } else {
    lines.push(`Issues (${result.issues.length}):`);
    for (const issue of result.issues) {
      const scope = issue.key ? `${issue.layer}, ${issue.key}` : issue.layer;
      const location = issue.file ? ` (${issue.file})` : "";
      lines.push(`  [${issue.severity}] ${issue.code} (${scope}): ${issue.message}${location}`);
    }
  }

  return lines.join("\n");
}

function runEffectiveConfigShow(context: ScoutCommandContext, args: string[]): void {
  const explicitProject = parseEffectiveProjectFlag(args);
  const currentDirectory = defaultScoutContextDirectory(context);
  const rawResult = loadLayeredConfig({
    currentDirectory,
    ...(explicitProject ? { projectRoot: explicitProject } : {}),
    env: context.env,
  });
  const result = redactLayeredConfigResult(rawResult);
  const outputJson = context.output.mode === "json" || args.includes("--json");

  if (outputJson) {
    context.output.writeText(`${JSON.stringify({
      schema: "scout.config.effective/v1",
      projectRoot: result.projectRoot,
      files: result.files,
      effective: result.effective,
      provenance: result.provenance,
      issues: result.issues,
    }, null, 2)}\n`);
    return;
  }

  context.output.writeText(renderEffectiveLayeredConfig(result));
}

async function runAgentNamesConfig(
  context: ScoutCommandContext,
  args: string[],
  jsonFlag: boolean,
): Promise<void> {
  const [action, ...rest] = args;

  if (!action || action === "show") {
    const config = loadUserConfig();
    const resolved = resolveProvisionalAgentNamePool(config);
    const lines = [
      `agent-names: ${describeProvisionalAgentNamePool(config)}`,
      `source: ${formatProvisionalAgentNamePoolSource(resolved)}`,
      `drop-in path: ${defaultProvisionalAgentNamesPath()}`,
      ...(resolved.names.length > 0
        ? [`preview: ${resolved.names.slice(0, 12).join(", ")}${resolved.names.length > 12 ? ", …" : ""}`]
        : []),
    ];
    writeConfigOutput(
      context,
      jsonFlag,
      {
        ok: true,
        description: describeProvisionalAgentNamePool(config),
        source: formatProvisionalAgentNamePoolSource(resolved),
        dropInPath: defaultProvisionalAgentNamesPath(),
        names: resolved.names,
      },
      () => lines.join("\n"),
    );
    return;
  }

  if (action === "init") {
    const empty = rest.includes("--empty");
    const mode = rest.includes("--extend") ? "extend" : "replace";
    const config = seedProvisionalAgentNamesInUserConfig({ empty, mode });
    saveUserConfig(config);
    const lines = [
      `Saved ${config.provisionalAgentNames?.length ?? 0} names to Scout settings (user.json)`,
      `mode: ${config.provisionalAgentNamesMode}`,
      empty
        ? "Edit with: scout config set agent-names ada,grace,linus"
        : "Trim or extend the list in settings, or switch mode with: scout config set agent-names-mode extend",
    ];
    writeConfigOutput(
      context,
      jsonFlag,
      {
        ok: true,
        count: config.provisionalAgentNames?.length ?? 0,
        mode: config.provisionalAgentNamesMode,
      },
      () => lines.join("\n"),
    );
    return;
  }

  throw new ScoutCliError([
    "usage: scout config agent-names [show]",
    "       scout config agent-names init [--empty] [--extend]",
  ].join("\n"));
}

function throwUsageError(): never {
  throw new ScoutCliError(formatUserConfigUsageLines().join("\n"));
}

export async function runConfigCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(formatUserConfigUsageLines().join("\n"));
    return;
  }
  const { json: jsonFlag, rest: cleanArgs } = stripJsonFlag(args);
  const [subcommand, id, ...rest] = cleanArgs;

  if (
    cleanArgs.includes("--effective")
    && (!subcommand || subcommand === "show" || subcommand.startsWith("--"))
  ) {
    runEffectiveConfigShow(context, subcommand === "show" ? args.slice(1) : args);
    return;
  }

  if (subcommand === "agent-names") {
    await runAgentNamesConfig(context, [id, ...rest].filter((item): item is string => item !== undefined), jsonFlag);
    return;
  }

  if (subcommand === "list") {
    const ids = listUserConfigFieldIds();
    writeConfigOutput(context, jsonFlag, { ok: true, ids }, () => ids.join("\n"));
    return;
  }

  if (subcommand === "set" && id === "agent-names-init-file") {
    const empty = rest.includes("--empty");
    const path = writeProvisionalAgentNamesFile({ empty });
    const lines = [
      `Wrote JSON name pool to ${path}`,
      "Advanced override only — prefer scout config agent-names init for Scout settings.",
    ];
    writeConfigOutput(context, jsonFlag, { ok: true, path, empty }, () => lines.join("\n"));
    return;
  }

  const field = id ? findUserConfigField(id) : undefined;

  if (subcommand === "set" && field) {
    let value: unknown;
    try {
      value = rest.length > 0 ? parseUserConfigFieldValue(field, rest) : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ScoutCliError(message);
    }

    // `scout config set` is the profile part of `scout settings`: the same
    // service validates the value, writes it, and records it in the change log.
    try {
      await createSettingsService().set(field.id, value ?? null, {
        actor: operatorCliActor("scout config"),
        context: { currentDirectory: defaultScoutContextDirectory(context) },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ScoutCliError(message);
    }
    const message = formatUserConfigSetMessage(field, value);
    writeConfigOutput(
      context,
      jsonFlag,
      { ok: true, id: field.id, value: value ?? null, message },
      () => message,
    );
    return;
  }

  if (subcommand === "get" && field) {
    const formatted = formatUserConfigFieldGet(field, loadUserConfig());
    writeConfigOutput(
      context,
      jsonFlag,
      { ok: true, id: field.id, value: formatted },
      () => formatted,
    );
    return;
  }

  if (!subcommand || subcommand === "show") {
    const userConfig = loadUserConfig();
    const lines = listUserConfigSummaryLines(userConfig);
    writeConfigOutput(
      context,
      jsonFlag,
      { ok: true, config: userConfig, lines },
      () => lines.join("\n"),
    );
    return;
  }

  if ((subcommand === "set" || subcommand === "get") && id && !field) {
    throw new ScoutCliError([
      `unknown config id: ${id}`,
      `known ids: ${listUserConfigFieldIds().join(", ")}`,
    ].join("\n"));
  }

  throwUsageError();
}