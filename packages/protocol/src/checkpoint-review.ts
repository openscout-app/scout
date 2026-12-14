/**
 * Portable projection of a validated `scout.checkpoint/v1` into a review model,
 * plain-text summary, optional A2UI v1.0 Basic Catalog messages, and A2A parts.
 *
 * Rules:
 * - Pure and side-effect free; callers validate through `projectCheckpointReview`.
 * - Review outcome is supplied by the caller and is never derived from check exit codes.
 * - Check status is derived from `exitCode === 0` alone.
 * - Untrusted content stays in data fields only (never component IDs, types, or actions).
 * - Private or unapproved fields (`cwd`, `assets`, `remotes`, `source`, `note`) are omitted.
 * - Commands containing absolute paths, home references, or `NAME=value` assignments are withheld.
 */

import type { A2APart } from "./a2a.js";
import {
  CHECKPOINT_LIMITS,
  validateCheckpoint,
  type CheckpointMissingFlag,
  type ScoutCheckpoint,
} from "./checkpoint.js";

export const CHECKPOINT_REVIEW_SCHEMA = "scout.checkpoint-review/v1" as const;

export const CHECKPOINT_REVIEW_OUTCOMES = ["completed", "failed", "cancelled"] as const;
export type CheckpointReviewOutcome = (typeof CHECKPOINT_REVIEW_OUTCOMES)[number];

export const CHECKPOINT_REVIEW_LABEL_MAX_CHARS = 160;

export const A2UI_PROTOCOL_VERSION = "1.0" as const;
export const A2UI_BASIC_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json" as const;
/**
 * MIME type tag attached to the A2A data part for A2UI messages.
 * Kept in one constant so strict A2A peer adjustments stay single-point.
 */
export const A2UI_MIME_TYPE = "application/a2ui+json" as const;
export const A2UI_MCP_META_KEY = "org.a2ui/ui" as const;
export const A2UI_MAX_CHECKS = CHECKPOINT_LIMITS.maxChecks;
export const A2UI_MAX_SERIALIZED_BYTES = 32 * 1024;
export const A2UI_ALLOWED_COMPONENTS = ["Card", "Column", "Text", "Tabs"] as const;

export interface CheckpointReviewInput {
  id: string;
  outcome: CheckpointReviewOutcome;
}

export type CheckpointReviewCheckStatus = "passed" | "failed";

export interface CheckpointReviewCheck {
  label: string;
  status: CheckpointReviewCheckStatus;
  exitCode: number;
  atHead: boolean | null;
}

export interface CheckpointReviewLines {
  summary: string;
  checks: string[];
  revision: string[];
}

export interface CheckpointReviewModel {
  schema: typeof CHECKPOINT_REVIEW_SCHEMA;
  review: {
    id: string;
    outcome: CheckpointReviewOutcome;
  };
  revision: {
    head: string;
    base: string | null;
    branch: string | null;
    dirty: boolean;
  };
  counts: {
    total: number;
    passed: number;
    failed: number;
  };
  checks: CheckpointReviewCheck[];
  missing: CheckpointMissingFlag[];
  lines: CheckpointReviewLines;
}

export type CheckpointReviewProjectionResult =
  | { ok: true; model: CheckpointReviewModel; text: string }
  | { ok: false; errors: string[] };

export interface A2UIPathBinding {
  "@path": string;
}

export interface A2UICardComponent {
  id: string;
  component: "Card";
  child: string;
}

export interface A2UIColumnComponent {
  id: string;
  component: "Column";
  children: string[];
}

export interface A2UITextComponent {
  id: string;
  component: "Text";
  text: A2UIPathBinding;
}

export interface A2UITabItem {
  title: string;
  child: string;
}

export interface A2UITabsComponent {
  id: string;
  component: "Tabs";
  tabs: A2UITabItem[];
}

export type A2UIComponent =
  | A2UICardComponent
  | A2UIColumnComponent
  | A2UITextComponent
  | A2UITabsComponent;

export interface A2UICreateSurfaceMessage {
  version: typeof A2UI_PROTOCOL_VERSION;
  createSurface: {
    surfaceId: string;
    catalogId: typeof A2UI_BASIC_CATALOG_ID;
  };
}

export interface A2UIUpdateComponentsMessage {
  version: typeof A2UI_PROTOCOL_VERSION;
  updateComponents: {
    surfaceId: string;
    components: A2UIComponent[];
  };
}

export interface A2UIUpdateDataModelMessage {
  version: typeof A2UI_PROTOCOL_VERSION;
  updateDataModel: {
    surfaceId: string;
    path: "/";
    value: {
      lines: CheckpointReviewLines;
    };
  };
}

export type A2UIMessage =
  | A2UICreateSurfaceMessage
  | A2UIUpdateComponentsMessage
  | A2UIUpdateDataModelMessage;

export interface A2UIReviewDataPart {
  data: A2UIMessage[];
  metadata: {
    mimeType: typeof A2UI_MIME_TYPE;
  };
}

const OUTCOME_SET = new Set<string>(CHECKPOINT_REVIEW_OUTCOMES);
// Keep each display line on one line and intact on UTF-8 transports. This
// includes Unicode separators, bidi overrides and unpaired UTF-16 surrogates.
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}]/u;

// Include redirections, shell operators and attached flags like -C/path.
// A literal closing tag in a command is data, not an input redirection.
const ABSOLUTE_PATH_PATTERN =
  /(?:^|[\s'"\x60(\[{,;:=|&>]|<(?!\/[\w.:-]+>)|(?:^|\s)-[a-z])(?:\/|[a-z]:[\\/]|\\\\|~[\w.+-]*[\\/])/i;
const HOME_REF_PATTERN =
  /(?:^|[\s'"\x60(\[{,;:=|&<>])~[\w.+-]*(?=$|[\s'"\x60)\]},;|&<>])|\$\{?(?:HOME|USERPROFILE|HOMEPATH)\b|%(?:HOME|USERPROFILE|HOMEPATH)%/i;
const ASSIGNMENT_PATTERN = /(?:^|[\s'"\x60(\[{,;:|&=])[a-z_]\w*\+?=/i;
const SECRET_FLAG_PATTERN =
  /(?:^|[\s'"\x60(\[{,;|&])--?[\w-]*(?:token|secret|password|passwd|api[-_]?key|credential|auth(?:orization)?)(?:[=:\s]|$)|\bauthorization\s*:/i;

const utf8Encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unsafeDisplayText(value: string): boolean {
  return CONTROL_CHAR_PATTERN.test(value)
    || ABSOLUTE_PATH_PATTERN.test(value)
    || HOME_REF_PATTERN.test(value)
    || ASSIGNMENT_PATTERN.test(value)
    || SECRET_FLAG_PATTERN.test(value);
}

/**
 * Withhold the whole command rather than trying to redact individual arguments.
 */
export function shouldWithholdCheckCommand(command: string): boolean {
  return unsafeDisplayText(command);
}

/**
 * Produces a bounded, publish-safe display label for a checkpoint check command.
 * Withholding runs on the full command before truncating to 160 characters.
 */
export function sanitizeCheckpointCheckLabel(command: string, index: number): string {
  const trimmed = command.trim();
  if (!trimmed || shouldWithholdCheckCommand(command)) {
    return `Check ${index + 1} (command withheld)`;
  }
  if (trimmed.length > CHECKPOINT_REVIEW_LABEL_MAX_CHARS) {
    const prefix = trimmed.slice(0, CHECKPOINT_REVIEW_LABEL_MAX_CHARS - 1);
    return `${prefix.replace(/[\ud800-\udbff]$/, "")}…`;
  }
  return trimmed;
}

function formatCheckLine(check: CheckpointReviewCheck): string {
  const qualifiers: string[] = [];
  if (check.status === "failed") {
    qualifiers.push(`exit ${check.exitCode}`);
  }
  if (check.atHead === false) {
    qualifiers.push("not at HEAD");
  } else if (check.atHead === null) {
    qualifiers.push("revision unrecorded");
  }
  return qualifiers.length > 0
    ? `- ${check.status} (${qualifiers.join(", ")}): ${check.label}`
    : `- ${check.status}: ${check.label}`;
}

function formatRevisionLines(
  revision: CheckpointReviewModel["revision"],
  missing: readonly CheckpointMissingFlag[],
): string[] {
  const baseText = revision.base ?? "unknown";
  const branchText = revision.branch ?? "detached";
  const dirtyText = revision.dirty ? "dirty" : "clean";
  const lines = [
    `Revision ${revision.head} (base ${baseText}, branch ${branchText}, ${dirtyText}).`,
  ];
  if (missing.length > 0) {
    lines.push(`Missing: ${missing.join(", ")}.`);
  }
  return lines;
}

/**
 * Builds the canonical review model from an already-validated checkpoint.
 * Prefer `projectCheckpointReview` for untrusted inputs.
 */
export function buildCheckpointReviewModel(
  checkpoint: ScoutCheckpoint,
  review: CheckpointReviewInput,
): CheckpointReviewModel {
  const checks: CheckpointReviewCheck[] = checkpoint.checks.map((check, index) => ({
    label: sanitizeCheckpointCheckLabel(check.command, index),
    status: check.exitCode === 0 ? "passed" : "failed",
    exitCode: check.exitCode,
    atHead: check.revision === null ? null : check.revision === checkpoint.subject.head,
  }));

  const passed = checks.filter((check) => check.status === "passed").length;
  const total = checks.length;
  const failed = total - passed;

  const revision: CheckpointReviewModel["revision"] = {
    head: checkpoint.subject.head,
    base: checkpoint.subject.base,
    branch: checkpoint.subject.branch,
    dirty: checkpoint.subject.dirty,
  };

  const missing: CheckpointMissingFlag[] = [...checkpoint.missing];
  const reviewMeta = {
    id: review.id.trim(),
    outcome: review.outcome,
  };

  const summary = `Review ${reviewMeta.id}: ${reviewMeta.outcome}. ${passed} of ${total} checks passed.`;
  const checkLines = checks.length > 0 ? checks.map(formatCheckLine) : ["No checks recorded."];
  const revisionLines = formatRevisionLines(revision, missing);

  return {
    schema: CHECKPOINT_REVIEW_SCHEMA,
    review: reviewMeta,
    revision,
    counts: { total, passed, failed },
    checks,
    missing,
    lines: {
      summary,
      checks: checkLines,
      revision: revisionLines,
    },
  };
}

/**
 * Builds the plain-text review solely from `model.lines` so text, structured
 * content, and A2UI data bindings always agree verbatim.
 */
export function renderCheckpointReviewText(model: CheckpointReviewModel): string {
  return [model.lines.summary, ...model.lines.checks, ...model.lines.revision].join("\n");
}

/**
 * Validates an untrusted checkpoint and review metadata, then projects them
 * into a single canonical review model and plain-text representation.
 */
export function projectCheckpointReview(
  input: unknown,
  review: CheckpointReviewInput,
): CheckpointReviewProjectionResult {
  const validated = validateCheckpoint(input);
  if (!validated.ok) return validated;

  const errors: string[] = [];
  const { branch } = validated.checkpoint.subject;
  if (branch !== null && unsafeDisplayText(branch)) {
    errors.push("subject.branch is unsafe for display");
  }

  if (!isPlainObject(review)) {
    errors.push("review metadata must be an object");
  } else {
    if (
      !Object.hasOwn(review, "id") ||
      typeof review.id !== "string" ||
      !review.id.trim() ||
      review.id.length > CHECKPOINT_LIMITS.idCharacters ||
      unsafeDisplayText(review.id)
    ) {
      errors.push("review.id must be a non-empty bounded identifier safe for display");
    }
    if (!Object.hasOwn(review, "outcome") || typeof review.outcome !== "string" || !OUTCOME_SET.has(review.outcome)) {
      errors.push("review.outcome must be 'completed', 'failed', or 'cancelled'");
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const model = buildCheckpointReviewModel(validated.checkpoint, review);
  return {
    ok: true,
    model,
    text: renderCheckpointReviewText(model),
  };
}

/**
 * Returns true only when `caps` explicitly offers A2UI v1.0 with the
 * pinned Basic Catalog URI.
 */
export function a2uiOffersBasicCatalog(caps: unknown): boolean {
  if (!isPlainObject(caps) || !Object.hasOwn(caps, A2UI_PROTOCOL_VERSION)) return false;
  const v1 = caps[A2UI_PROTOCOL_VERSION];
  if (!isPlainObject(v1) || !Object.hasOwn(v1, "supportedCatalogIds")) return false;
  const supported = v1.supportedCatalogIds;
  if (!Array.isArray(supported)) return false;
  let basic = false;
  for (const id of supported) {
    if (typeof id !== "string") return false;
    if (id === A2UI_BASIC_CATALOG_ID) basic = true;
  }
  return basic;
}

/**
 * Builds read-only A2UI v1.0 Basic Catalog messages (`createSurface`,
 * `updateComponents`, `updateDataModel`) for a projected checkpoint review.
 *
 * Returns `null` for incomplete lines, an invalid surface ID, or a payload
 * exceeding the 32-check or 32 KiB serialized budget.
 */
export function a2uiMessagesForReview(
  model: CheckpointReviewModel,
  surfaceId: string,
): A2UIMessage[] | null {
  const trimmedSurfaceId = typeof surfaceId === "string" ? surfaceId.trim() : "";
  if (
    !trimmedSurfaceId ||
    trimmedSurfaceId.length > CHECKPOINT_LIMITS.idCharacters ||
    CONTROL_CHAR_PATTERN.test(surfaceId)
  ) {
    return null;
  }

  // The projection already supplies a single placeholder for an empty check
  // list and an optional second revision line for missing evidence. Never
  // invent replacement text here, or bind a non-string into a Text node.
  const lines = model?.lines;
  if (
    !Array.isArray(model?.checks) || model.checks.length > A2UI_MAX_CHECKS ||
    !Array.isArray(lines?.checks) || lines.checks.length !== Math.max(1, model.checks.length) ||
    !Array.isArray(lines.revision) || lines.revision.length < 1 || lines.revision.length > 2
  ) return null;
  const checkLines = [...lines.checks];
  const revisionLines = [...lines.revision];
  for (const line of [lines.summary, ...checkLines, ...revisionLines]) {
    if (typeof line !== "string" || !line || line.length > A2UI_MAX_SERIALIZED_BYTES || CONTROL_CHAR_PATTERN.test(line)) {
      return null;
    }
  }

  const checkIds: string[] = [];
  const checkComponents: A2UITextComponent[] = [];
  for (let i = 0; i < checkLines.length; i += 1) {
    const id = `check-${i}`;
    checkIds.push(id);
    checkComponents.push({
      id,
      component: "Text",
      text: { "@path": `/lines/checks/${i}` },
    });
  }

  const revisionIds: string[] = [];
  const revisionComponents: A2UITextComponent[] = [];
  for (let i = 0; i < revisionLines.length; i += 1) {
    const id = `revision-${i}`;
    revisionIds.push(id);
    revisionComponents.push({
      id,
      component: "Text",
      text: { "@path": `/lines/revision/${i}` },
    });
  }

  const components: A2UIComponent[] = [
    {
      id: "root",
      component: "Card",
      child: "layout",
    },
    {
      id: "layout",
      component: "Column",
      children: ["headline", "tabs"],
    },
    {
      id: "headline",
      component: "Text",
      text: { "@path": "/lines/summary" },
    },
    {
      id: "tabs",
      component: "Tabs",
      tabs: [
        { title: "Checks", child: "checks-column" },
        { title: "Revision", child: "revision-column" },
      ],
    },
    {
      id: "checks-column",
      component: "Column",
      children: checkIds,
    },
    ...checkComponents,
    {
      id: "revision-column",
      component: "Column",
      children: revisionIds,
    },
    ...revisionComponents,
  ];

  const messages: A2UIMessage[] = [
    {
      version: A2UI_PROTOCOL_VERSION,
      createSurface: {
        surfaceId: trimmedSurfaceId,
        catalogId: A2UI_BASIC_CATALOG_ID,
      },
    },
    {
      version: A2UI_PROTOCOL_VERSION,
      updateComponents: {
        surfaceId: trimmedSurfaceId,
        components,
      },
    },
    {
      version: A2UI_PROTOCOL_VERSION,
      updateDataModel: {
        surfaceId: trimmedSurfaceId,
        path: "/",
        value: {
          lines: {
            summary: lines.summary,
            checks: checkLines,
            revision: revisionLines,
          },
        },
      },
    },
  ];

  const serializedBytes = utf8Encoder.encode(JSON.stringify(messages)).byteLength;
  if (serializedBytes > A2UI_MAX_SERIALIZED_BYTES) {
    return null;
  }

  return messages;
}

/**
 * Wraps A2UI v1.0 messages as an A2A data part tagged with `A2UI_MIME_TYPE`.
 */
export function a2uiReviewDataPart(messages: readonly A2UIMessage[]): A2UIReviewDataPart {
  return {
    data: [...messages],
    metadata: {
      mimeType: A2UI_MIME_TYPE,
    },
  };
}

/**
 * Builds A2A artifact parts for a projected checkpoint review: always includes
 * the plain-text part, and appends the A2UI data part only when the peer offers
 * the A2UI 1.0 Basic Catalog and the messages fit within budget.
 */
export function a2aCheckpointReviewParts(
  text: string,
  model: CheckpointReviewModel,
  rendererOffer: unknown,
  surfaceId: string,
): A2APart[] {
  const parts: A2APart[] = [{ text }];
  if (!a2uiOffersBasicCatalog(rendererOffer)) return parts;
  const messages = a2uiMessagesForReview(model, surfaceId);
  // Only attach a surface that describes this exact fallback, never a stale review.
  if (messages && text === renderCheckpointReviewText(model)) {
    parts.push(a2uiReviewDataPart(messages));
  }
  return parts;
}
