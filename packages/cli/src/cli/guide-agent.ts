/**
 * The agent behind the guide: one agent-sessions session on the operator's own
 * Claude Code or Codex, with the harness, model and effort they picked.
 *
 * A pick changes the next question. The old session closes and the next one
 * starts with the guide's recent turns in its prompt, so the conversation
 * carries over.
 */

import { createLocalAgentClient, type LocalAgentClient } from "@openscout/agent-sessions/local";
import { ONE_SHOT_DEFAULT_MODELS, ONE_SHOT_HARNESSES, type OneShotHarness } from "@openscout/runtime/harnesses";
import { loadUserConfig, saveUserConfig } from "@openscout/runtime/user-config";

export type GuideAgentChoice = { harness: OneShotHarness; model: string; effort?: string };

/** Models and effort levels Scout knows for each harness, as `/models` reads them. */
export type GuideCatalog = Partial<Record<OneShotHarness, { models: string[]; efforts: string[] }>>;

export function isGuideHarness(value: string | undefined): value is OneShotHarness {
  return ONE_SHOT_HARNESSES.includes(value as OneShotHarness);
}

export function guideChoiceLabel(choice: GuideAgentChoice): string {
  return [choice.harness, choice.model, choice.effort].filter(Boolean).join(" · ");
}

/**
 * A model name as people type it. An exact id wins; otherwise the newest id
 * that contains the name, as `claude --model opus` does. The current harness
 * is searched first, then the other one.
 */
export function resolveGuideModel(
  name: string,
  current: OneShotHarness,
  catalog: GuideCatalog,
): { harness: OneShotHarness; model: string } | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  const order = [current, ...ONE_SHOT_HARNESSES.filter(h => h !== current)];
  for (const harness of order) {
    const model = catalog[harness]?.models.find(id => id.toLowerCase() === wanted);
    if (model) return { harness, model };
  }
  for (const harness of order) {
    const model = catalog[harness]?.models.find(id => id.toLowerCase().includes(wanted));
    if (model) return { harness, model };
  }
  return null;
}

/** The pick to start with: flags, then the saved pick, then the harness with more quota left. */
export function initialGuideChoice(
  flags: Partial<GuideAgentChoice>,
  saved: { harness?: string; model?: string; effort?: string } | undefined,
  order: OneShotHarness[],
): GuideAgentChoice {
  const savedHarness = isGuideHarness(saved?.harness) ? saved.harness : undefined;
  const harness = flags.harness ?? savedHarness ?? order[0] ?? "claude";
  const sameAsSaved = harness === savedHarness;
  return {
    harness,
    model: flags.model ?? (sameAsSaved ? saved?.model : undefined) ?? ONE_SHOT_DEFAULT_MODELS[harness],
    ...((flags.effort ?? (sameAsSaved ? saved?.effort : undefined)) ? { effort: flags.effort ?? saved?.effort } : {}),
  };
}

export function readSavedGuideChoice(): { harness?: string; model?: string; effort?: string } | undefined {
  try {
    return loadUserConfig().guide;
  } catch {
    return undefined;
  }
}

export function saveGuideChoice(choice: GuideAgentChoice): void {
  try {
    const config = loadUserConfig();
    // Replace the pick; keep the rest of `guide`, such as its commands.
    const { harness: _harness, model: _model, effort: _effort, ...rest } = config.guide ?? {};
    saveUserConfig({ ...config, guide: { ...rest, ...choice } });
  } catch {
    // The pick still applies to this run; only remembering it failed.
  }
}

export type GuideAgent = {
  get(): GuideAgentChoice;
  /** Switch from the next question on. */
  set(choice: GuideAgentChoice): void;
  /** True until the current session has answered once: its prompt should carry the earlier turns. */
  fresh(): boolean;
  answer(input: { prompt: string; signal: AbortSignal }): Promise<{ text: string; harness: string; model: string }>;
  close(): Promise<void>;
};

/** Codex features that reach past the folder: off for the guide's session. */
const GUIDE_CODEX_FEATURES_OFF = [
  "plugins", "apps", "remote_plugin", "computer_use", "browser_use", "browser_use_external",
  "in_app_browser", "goals", "image_generation", "multi_agent", "multi_agent_v2", "view_image",
];

export const GUIDE_CODEX_LOCKDOWN = {
  sandbox: "read-only",
  approvalPolicy: "never",
  launchArgs: [
    "-c", "mcp_servers={}",
    "-c", 'web_search="disabled"',
    ...GUIDE_CODEX_FEATURES_OFF.flatMap(feature => ["-c", `features.${feature}=false`]),
  ],
};

export function openGuideAgent(cwd: string, initial: GuideAgentChoice, system: string): GuideAgent {
  let choice = initial;
  let client: Promise<LocalAgentClient> | null = null;
  const closeClient = async (pending: Promise<LocalAgentClient> | null) => {
    if (pending) await (await pending.catch(() => null))?.close().catch(() => undefined);
  };
  return {
    get: () => choice,
    set(next) {
      const previous = client;
      client = null;
      choice = next;
      void closeClient(previous);
    },
    fresh: () => client === null,
    async answer({ prompt, signal }) {
      const current = choice;
      client ??= createLocalAgentClient({
        harness: current.harness,
        cwd,
        systemPrompt: `${system}\n\nYou run as ${current.harness === "claude" ? "Claude Code" : "Codex"} (${current.model}) in a session the scout CLI opened on this machine. Say so if asked which model you are.`,
        model: current.model,
        ...(current.effort ? { reasoningEffort: current.effort } : {}),
        // The guide answers from the context it is given. Claude Code gets no tools;
        // Codex cannot drop its shell, so it reads only: a read-only sandbox, no approvals,
        // and no MCP servers, plugins, browser, computer use, web search or image tools.
        adapterOptions: current.harness === "claude" ? { tools: "" } : GUIDE_CODEX_LOCKDOWN,
        warmth: "lazy",
      });
      const result = await (await client).turn({ input: prompt, timeoutMs: 120_000, signal });
      const reported = typeof result.metadata?.model === "string" ? result.metadata.model : undefined;
      return { text: result.text, harness: result.harness, model: reported ?? current.model };
    },
    close: () => closeClient(client),
  };
}
