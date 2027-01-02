/**
 * What this host's harness files say about the account behind each harness: a
 * label for it, and the models it can use when the harness keeps that list.
 *
 *   codex   <codex home>/models_cache.json, the list Codex fetched for the
 *           signed-in account
 *   kimi    <kimi home>/config.toml, the models and provider Kimi Code writes
 *           when it signs in. Entries on other providers were added by hand, so
 *           they do not count as the account's list.
 *   claude  .claude.json, the plan name only. Claude Code keeps no model list.
 *
 * Reads are best-effort, like the harness model preferences: a missing or
 * malformed file is an absent fact. No credential file is opened, no request is
 * sent, and names and email addresses are not returned.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

import { claudeConfigFilePath } from "./claude-folder-trust.js";
import { codexConfigDirectory, type HarnessModelPreferenceOptions } from "./harness-model-preferences.js";

export interface HarnessAccountModel {
  id: string;
  label?: string;
  /** The harness does not offer it by name. It still counts as available. */
  hidden?: boolean;
}

export interface HarnessAccount {
  /** The account or subscription in words. Null when the harness does not say. */
  label: string | null;
  /** The account's own model list. Null when the harness keeps none. */
  models: HarnessAccountModel[] | null;
  /** When the harness wrote the list. */
  listedAt?: number;
}

export type HarnessAccounts = Readonly<Record<string, HarnessAccount>>;

/** Environment settings that decide how Claude Code signs in, in its order. */
const CLAUDE_ENV_ACCOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["CLAUDE_CODE_USE_BEDROCK", "AWS Bedrock"],
  ["CLAUDE_CODE_USE_VERTEX", "Google Vertex AI"],
  ["CLAUDE_CODE_USE_FOUNDRY", "Microsoft Foundry"],
  ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN in the runtime's environment"],
  ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY in the runtime's environment"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN in the runtime's environment"],
];

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const table = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function parseJson(content: string | null): Record<string, unknown> | null {
  if (content === null) return null;
  try {
    return table(JSON.parse(content));
  } catch {
    return null;
  }
}

function claudeAccount(env: NodeJS.ProcessEnv, content: string | null): HarnessAccount {
  const chosen = CLAUDE_ENV_ACCOUNTS.find(([name]) => env[name]?.trim());
  if (chosen) return { label: chosen[1], models: null };
  const account = table(parseJson(content)?.oauthAccount);
  const plan = text(account?.planDisplayName)
    ?? text(account?.organizationType)?.replace(/^claude_/, "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  return { label: plan ? `Claude ${plan} plan` : null, models: null };
}

function codexAccount(content: string | null): HarnessAccount {
  const cache = parseJson(content);
  if (!Array.isArray(cache?.models)) return { label: null, models: null };
  const models = cache.models.flatMap((entry): HarnessAccountModel[] => {
    const model = table(entry);
    const id = text(model?.slug);
    if (!id) return [];
    const label = text(model?.display_name);
    return [{ id, ...(label ? { label } : {}), ...(model?.visibility === "hide" ? { hidden: true } : {}) }];
  });
  const listedAt = Date.parse(text(cache.fetched_at) ?? "");
  return {
    label: null,
    models: models.length ? models : null,
    ...(Number.isFinite(listedAt) ? { listedAt } : {}),
  };
}

function kimiAccount(content: string | null): HarnessAccount {
  let config: Record<string, unknown> | null = null;
  try {
    config = content === null ? null : table(parseToml(content));
  } catch {
    // A file Kimi Code is still writing, or one edited by hand.
  }
  const managed = Object.entries(table(config?.models) ?? {}).flatMap(([id, entry]) => {
    const model = table(entry);
    const provider = text(model?.provider);
    return provider?.startsWith("managed:") ? [{ id, provider, label: text(model?.display_name) }] : [];
  });
  if (!managed.length) return { label: null, models: null };
  return {
    label: `${[...new Set(managed.map((model) => model.provider.slice("managed:".length)))].join(", ")} subscription`,
    models: managed.map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
  };
}

export async function readHarnessAccounts(options: HarnessModelPreferenceOptions = {}): Promise<HarnessAccounts> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME?.trim() ?? homedir();
  const read = options.readFile ?? ((path: string) => readFile(path, "utf8").catch(() => null));
  const codexDirectory = codexConfigDirectory(env, home, Boolean(options.env || options.homeDir));
  const [claude, codex, kimi] = await Promise.all([
    read(options.homeDir && !env.CLAUDE_CONFIG_DIR?.trim() ? join(home, ".claude.json") : claudeConfigFilePath(env)),
    codexDirectory ? read(join(codexDirectory, "models_cache.json")) : null,
    read(join(env.KIMI_CODE_HOME?.trim() || join(home, ".kimi-code"), "config.toml")),
  ]);
  return { claude: claudeAccount(env, claude), codex: codexAccount(codex), kimi: kimiAccount(kimi) };
}
