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
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";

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

async function runAgentNamesConfig(args: string[]): Promise<void> {
  const [action, ...rest] = args;

  if (!action || action === "show") {
    const config = loadUserConfig();
    const resolved = resolveProvisionalAgentNamePool(config);
    console.log(`agent-names: ${describeProvisionalAgentNamePool(config)}`);
    console.log(`source: ${formatProvisionalAgentNamePoolSource(resolved)}`);
    console.log(`drop-in path: ${defaultProvisionalAgentNamesPath()}`);
    if (resolved.names.length > 0) {
      console.log(`preview: ${resolved.names.slice(0, 12).join(", ")}${resolved.names.length > 12 ? ", …" : ""}`);
    }
    return;
  }

  if (action === "init") {
    const empty = rest.includes("--empty");
    const mode = rest.includes("--extend") ? "extend" : "replace";
    const config = seedProvisionalAgentNamesInUserConfig({ empty, mode });
    saveUserConfig(config);
    console.log(`Saved ${config.provisionalAgentNames?.length ?? 0} names to Scout settings (user.json)`);
    console.log(`mode: ${config.provisionalAgentNamesMode}`);
    console.log(empty
      ? "Edit with: scout config set agent-names ada,grace,linus"
      : "Trim or extend the list in settings, or switch mode with: scout config set agent-names-mode extend");
    return;
  }

  console.error("usage: scout config agent-names [show]");
  console.error("       scout config agent-names init [--empty] [--extend]");
  process.exit(1);
}

function printUsage(): never {
  for (const line of formatUserConfigUsageLines()) {
    console.error(line);
  }
  process.exit(1);
}

export async function runConfigCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(formatUserConfigUsageLines().join("\n"));
    return;
  }
  const [subcommand, id, ...rest] = args;

  if (
    args.includes("--effective")
    && (!subcommand || subcommand === "show" || subcommand.startsWith("--"))
  ) {
    runEffectiveConfigShow(context, subcommand === "show" ? args.slice(1) : args);
    return;
  }

  if (subcommand === "agent-names") {
    await runAgentNamesConfig(rest);
    return;
  }

  if (subcommand === "list") {
    for (const fieldId of listUserConfigFieldIds()) {
      console.log(fieldId);
    }
    return;
  }

  if (subcommand === "set" && id === "agent-names-init-file") {
    const empty = rest.includes("--empty");
    const path = writeProvisionalAgentNamesFile({ empty });
    console.log(`Wrote JSON name pool to ${path}`);
    console.log("Advanced override only — prefer scout config agent-names init for Scout settings.");
    return;
  }

  const field = id ? findUserConfigField(id) : undefined;

  if (subcommand === "set" && field) {
    let value: unknown;
    try {
      value = rest.length > 0 ? parseUserConfigFieldValue(field, rest) : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exit(1);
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
      console.error(message);
      process.exit(1);
    }
    console.log(formatUserConfigSetMessage(field, value));
    return;
  }

  if (subcommand === "get" && field) {
    console.log(formatUserConfigFieldGet(field, loadUserConfig()));
    return;
  }

  if (!subcommand || subcommand === "show") {
    for (const line of listUserConfigSummaryLines(loadUserConfig())) {
      console.log(line);
    }
    return;
  }

  if ((subcommand === "set" || subcommand === "get") && id && !field) {
    console.error(`unknown config id: ${id}`);
    console.error(`known ids: ${listUserConfigFieldIds().join(", ")}`);
    process.exit(1);
  }

  printUsage();
}