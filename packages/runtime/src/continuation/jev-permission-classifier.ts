/**
 * System-1 non-generative permission classifier backed by Jev (TypeSafe).
 *
 * Used strictly on novel / gray-zone permission calls where deterministic
 * rules have already ruled out hard denies, secrets, destructive ops, and
 * explicit operator rules. Never overrides hard stops; fails closed (returns
 * null on timeout/error/missing key) so hooks never stall.
 */

export type JevPermissionBucket = "routine" | "reviewable" | "hold";

export type JevPermissionClassification = {
  provider: "jev";
  model: string;
  bucket: JevPermissionBucket;
  confidence: number;
  reason: string;
  latencyMs: number;
};

export type JevPermissionInput = {
  harness: string;
  toolName: string;
  command: string | null;
  summary: string;
  projectRoot: string;
  risk: string;
  firstSeen: boolean;
  rule?: string;
};

export type JevPermissionClassifierOptions = {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai/v1";
export const DEFAULT_JEV_MODEL = "jev-latest";
export const DEFAULT_JEV_TIMEOUT_MS = 600;
const MIN_ROUTINE_CONFIDENCE = 0.75;
const MIN_REVIEWABLE_CONFIDENCE = 0.65;
const MAX_REASON_CHARS = 140;

const SYSTEM_PROMPT = [
  "You classify a coding-agent permission request into one of three buckets for an operator running Turbo mode:",
  '- "routine": strictly mechanical, read-only or standard local dev/test step with no judgment call (safe to run immediately).',
  '- "reviewable": novel local mutation, multi-step shell script with variables, or unfamiliar tool call that is likely fine after a short countdown unless the operator holds/denies it.',
  '- "hold": looks like an opinion or judgment call about what to do, changes external/shared state, modifies important config/git history, or has unclear intent (wait for the operator, never auto-apply).',
  'Reply with ONLY compact JSON: {"bucket":"routine"|"reviewable"|"hold","confidence":0.0-1.0,"reason":"one short plain phrase (<= 100 chars)"}',
].join("\n");

function clampReason(value: string): string {
  const cleaned = value.replace(/\s+/gu, " ").trim();
  if (!cleaned) return "classified by Jev";
  return cleaned.length > MAX_REASON_CHARS ? `${cleaned.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…` : cleaned;
}

/**
 * Parse and calibrate Jev's JSON response fail-closed:
 * - Low-confidence `routine` (< 0.75) downgrades to `reviewable`.
 * - Low-confidence `reviewable` (< 0.65) downgrades to `hold`.
 * - Malformed JSON or unknown bucket returns null.
 */
export function parseJevPermissionResponse(
  rawText: string,
  meta: { model: string; latencyMs: number },
): JevPermissionClassification | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const rawBucket = typeof record.bucket === "string" ? record.bucket.trim().toLowerCase() : "";
  if (rawBucket !== "routine" && rawBucket !== "reviewable" && rawBucket !== "hold") return null;
  const confidence = typeof record.confidence === "number" && Number.isFinite(record.confidence)
    ? Math.max(0, Math.min(1, record.confidence))
    : NaN;
  if (!Number.isFinite(confidence)) return null;
  const reason = typeof record.reason === "string" ? clampReason(record.reason) : "classified by Jev";

  let bucket: JevPermissionBucket = rawBucket;
  if (bucket === "routine" && confidence < MIN_ROUTINE_CONFIDENCE) {
    bucket = confidence >= MIN_REVIEWABLE_CONFIDENCE ? "reviewable" : "hold";
  } else if (bucket === "reviewable" && confidence < MIN_REVIEWABLE_CONFIDENCE) {
    bucket = "hold";
  }
  return {
    provider: "jev",
    model: meta.model,
    bucket,
    confidence,
    reason,
    latencyMs: Math.max(0, Math.round(meta.latencyMs)),
  };
}

export function buildJevPermissionPrompt(input: JevPermissionInput): string {
  const lines = [
    `harness: ${input.harness}`,
    `tool: ${input.toolName}`,
    `project: ${input.projectRoot}`,
    `static_risk: ${input.risk}`,
    `first_seen_shape: ${input.firstSeen ? "yes" : "no"}`,
    ...(input.rule ? [`rule: ${input.rule}`] : []),
    ...(input.command ? [`command: ${input.command.slice(0, 800)}`] : []),
    `summary: ${input.summary.slice(0, 400)}`,
  ];
  return lines.join("\n");
}

export async function classifyPermissionWithJev(
  input: JevPermissionInput,
  options: JevPermissionClassifierOptions = {},
): Promise<JevPermissionClassification | null> {
  const apiKey = (options.apiKey ?? process.env.TYPESAFE_API_KEY ?? "").trim();
  if (!apiKey) return null;
  const baseUrl = (options.baseUrl ?? process.env.TYPESAFE_BASE_URL ?? DEFAULT_JEV_BASE_URL).trim().replace(/\/+$/, "");
  const model = (options.model ?? process.env.OPENSCOUT_JEV_MODEL ?? DEFAULT_JEV_MODEL).trim() || DEFAULT_JEV_MODEL;
  const timeoutMs = Math.max(100, Math.min(3_000, Math.floor(options.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS)));
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const startedAt = now();

  try {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 120,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildJevPermissionPrompt(input) },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = await response.json() as {
      choices?: Array<{ message?: { content?: unknown } }>;
      model?: unknown;
    };
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    return parseJevPermissionResponse(content, {
      model: typeof payload?.model === "string" && payload.model.trim() ? payload.model.trim() : model,
      latencyMs: now() - startedAt,
    });
  } catch {
    return null;
  }
}

export function isJevClassifierConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.TYPESAFE_API_KEY?.trim());
}
