/**
 * MCP tool result adapter for portable checkpoint reviews (`scout.checkpoint-review/v1`).
 *
 * Projects validated checkpoint evidence into plain text, `structuredContent`, and
 * optional A2UI v1.0 Basic Catalog messages under `_meta["org.a2ui/ui"].messages`
 * only when the client explicitly offers the Basic Catalog and the payload fits
 * within budget.
 */

import { randomUUID } from "node:crypto";
import {
  A2UI_MCP_META_KEY,
  a2uiMessagesForReview,
  a2uiOffersBasicCatalog,
  projectCheckpointReview,
  type A2UIMessage,
  type CheckpointReviewInput,
} from "@openscout/protocol";

export const CHECKPOINT_REVIEW_INVALID_ERROR = "Checkpoint review evidence is invalid." as const;
export const CHECKPOINT_REVIEW_UNAVAILABLE_ERROR = "Checkpoint review is not available." as const;

export interface ScoutCheckpointReviewRecord {
  checkpoint: unknown;
  review: CheckpointReviewInput;
}

export interface CheckpointReviewToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
  _meta?: Record<string, unknown> & {
    [A2UI_MCP_META_KEY]?: {
      messages: A2UIMessage[];
    };
  };
}

export function createCheckpointReviewSurfaceId(): string {
  return `urn:uuid:${randomUUID()}`;
}

function ownField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) {
    return undefined;
  }
  return (value as Record<string, unknown>)[key];
}

/**
 * A2UI MCP binding at a2ui-project/a2ui@0ceb6de, lines 611–620: first nonempty
 * rendererCapabilities wins. An incompatible request must not inherit a
 * compatible session catalog, or affect the next call on that session.
 */
export function readClientA2UIOffer(capabilities: unknown, requestMeta?: unknown): unknown {
  const request = ownField(requestMeta, "io.modelcontextprotocol/clientCapabilities");
  for (const entry of [
    ownField(ownField(request, "extensions"), A2UI_MCP_META_KEY),
    ownField(requestMeta, "a2ui"),
    ownField(ownField(capabilities, "extensions"), A2UI_MCP_META_KEY),
    ownField(capabilities, "a2ui"),
  ]) {
    const offer = ownField(entry, "rendererCapabilities");
    if (offer && typeof offer === "object" && !Array.isArray(offer) && Object.keys(offer).length > 0) {
      return offer;
    }
  }
  return undefined;
}

export function checkpointReviewUnavailableToolResult(): CheckpointReviewToolResult {
  return {
    content: [{ type: "text", text: CHECKPOINT_REVIEW_UNAVAILABLE_ERROR }],
    isError: true,
  };
}

export function checkpointReviewToolResult(
  checkpoint: unknown,
  review: CheckpointReviewInput,
  rendererOffer?: unknown,
  options: { surfaceId?: string } = {},
): CheckpointReviewToolResult {
  const projected = projectCheckpointReview(checkpoint, review);
  if (!projected.ok) {
    return {
      content: [{ type: "text", text: CHECKPOINT_REVIEW_INVALID_ERROR }],
      isError: true,
    };
  }

  const result: CheckpointReviewToolResult = {
    content: [{ type: "text", text: projected.text }],
    structuredContent: { ...projected.model },
    isError: false,
  };

  if (a2uiOffersBasicCatalog(rendererOffer)) {
    const surfaceId = options.surfaceId ?? createCheckpointReviewSurfaceId();
    const messages = a2uiMessagesForReview(projected.model, surfaceId);
    if (messages) {
      result._meta = {
        [A2UI_MCP_META_KEY]: { messages },
      };
    }
  }

  return result;
}
