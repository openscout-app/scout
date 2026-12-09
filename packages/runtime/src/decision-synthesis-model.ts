import { complete } from "@openscout/agent-sessions/local";

import type { DecisionModel } from "./decision-synthesis.js";
import { resolveClaudeExecutable } from "./tool-resolution.js";

/**
 * The model the harness picks for a card: Claude Code's own `haiku` alias, so
 * the harness resolves it to its current small model. Override it with
 * `SCOUT_DECISION_SYNTHESIS_MODEL` (any value `claude --model` accepts).
 */
export const DECISION_SYNTHESIS_MODEL = "haiku";
const TIMEOUT_MS = 90_000;

/** The short system prompt that replaces Claude Code's default one. */
const DECISION_SYNTHESIS_SYSTEM = "You read text and reply with one JSON object. You use no tools.";

/**
 * Whether this runtime can lay asks out as cards: the Claude CLI resolves,
 * and `SCOUT_DECISION_SYNTHESIS` is not `0` or `off`. The call uses the
 * operator's signed-in harness, so there is no key to configure.
 */
export function decisionSynthesisConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !decisionSynthesisSwitchedOff(env) && resolveClaudeExecutable(env) !== null;
}

function decisionSynthesisSwitchedOff(env: NodeJS.ProcessEnv): boolean {
  const value = env.SCOUT_DECISION_SYNTHESIS?.trim().toLowerCase();
  return value === "0" || value === "off" || value === "false";
}

/** Take the one JSON object out of the harness's reply. Anything else is no output. */
export function parseHarnessJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

type SchemaNode = {
  type?: string;
  enum?: readonly string[];
  description?: string;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  anyOf?: readonly SchemaNode[];
};

/**
 * The reply's shape, written out for the model: one example object with a
 * placeholder per field, then one rule per field. A raw JSON Schema invites
 * the model to echo the schema itself; the runtime still validates the reply
 * against the schema.
 */
export function describeJsonShape(schema: Record<string, unknown>): string {
  const rules: string[] = [];
  const shape = (node: SchemaNode, path: string): string => {
    if (node.description) rules.push(`- ${path}: ${node.description}`);
    if (node.anyOf) return node.anyOf.map((option) => shape({ ...option, description: undefined }, path)).join(" or ");
    if (node.enum) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
    if (node.type === "object" && node.properties) {
      const fields = Object.entries(node.properties).map(([key, child]) => `${JSON.stringify(key)}: ${shape(child, path ? `${path}.${key}` : key)}`);
      return `{ ${fields.join(", ")} }`;
    }
    if (node.type === "array" && node.items) return `[ ${shape(node.items, `${path}[]`)}, ... ]`;
    if (node.type === "boolean") return "true | false";
    if (node.type === "null") return "null";
    return "\"...\"";
  };
  const example = shape(schema as SchemaNode, "");
  return [`The object has exactly this shape:\n${example}`, `Fields:\n${rules.join("\n")}`].join("\n\n");
}

/**
 * One turn on the operator's signed-in Claude Code, through agent-sessions'
 * one-shot `complete()`: the harness's small model at low effort, no tools,
 * no MCP servers, no skills, nothing saved, in an empty temporary folder. Each
 * card is its own call, so no card sees another's text. No retries: a failed
 * turn leaves the plain ask.
 */
export function createDecisionModel(
  env: NodeJS.ProcessEnv = process.env,
  deps: { complete?: typeof complete } = {},
): DecisionModel | undefined {
  if (decisionSynthesisSwitchedOff(env)) return undefined;
  if (!deps.complete && !decisionSynthesisConfigured(env)) return undefined;
  const model = env.SCOUT_DECISION_SYNTHESIS_MODEL?.trim() || DECISION_SYNTHESIS_MODEL;
  const run = deps.complete ?? complete;
  return {
    model,
    via: "claude-cli",
    async extract({ system, prompt, schema }) {
      const { text } = await run({
        harness: "claude",
        model,
        effort: "low",
        tools: "none",
        systemPrompt: [
          DECISION_SYNTHESIS_SYSTEM,
          system,
          "Reply with exactly one JSON object holding your reading of the question, and nothing else: no prose, no code fence.",
          describeJsonShape(schema),
        ].join("\n\n"),
        input: prompt,
        timeoutMs: TIMEOUT_MS,
      });
      return { output: parseHarnessJson(text) };
    },
  };
}
