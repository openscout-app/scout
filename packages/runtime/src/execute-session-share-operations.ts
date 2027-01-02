import { z } from "zod";

import { ExecuteOperationError, type ExecuteOperation } from "./execute-operations.js";
import { readWebAuthToken, resolveWebPort } from "./local-config.js";

/**
 * Live session sharing through `execute({ op, args })`:
 *
 * - `session.share.start` — create a 3-tier watch link (`link`, `link_signin`, `signin_only`)
 * - `session.share.stop` — end sharing immediately
 * - `session.share.questions` — toggle opt-in inline guest point-and-ask
 * - `session.share.decide` — operator-only forward / dismiss / save_draft for a guest question
 *
 * The Scout desktop/web app on localhost holds the team OAuth connection and
 * performs the hosted-chat calls; the broker and MCP server never see that
 * credential directly.
 */

const SESSION_ID_RE = /^[\w-][\w.:-]{0,127}$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;

export const SESSION_SHARE_ACCESS_TIERS = ["link", "link_signin", "signin_only"] as const;
export type SessionShareAccessTier = (typeof SESSION_SHARE_ACCESS_TIERS)[number];

export interface SessionShareGuestQuestion {
  questionId: string;
  sessionId: string;
  targetTurnId: string;
  targetExcerpt?: string;
  authorId: string;
  authorName: string;
  body: string;
  status: "asked" | "forwarding" | "forwarded" | "failed" | "dismissed" | "saved_draft";
  forwardedBy?: string;
  forwardedAt?: number;
  failureReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionShareStatusResult {
  active: boolean;
  cloudEndUnconfirmed?: boolean;
  spaceId?: string;
  guests?: Array<{ principalId: string; displayName: string }>;
  title?: string;
  recipientEmail?: string;
  linkOnly?: boolean;
  requireSignIn?: boolean;
  signInOnly?: boolean;
  accessTier?: SessionShareAccessTier;
  inviteId?: string;
  expiresAt?: number;
  inviteUrl?: string;
  startedAt?: number;
  includeEarlier?: boolean;
  allowGuestQuestions?: boolean;
  guestQuestions?: SessionShareGuestQuestion[];
  emailDelivery?: "sent" | "off" | "failed";
}

export interface SessionShareExecuteDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  resolvePort?: () => number;
  readToken?: (env: NodeJS.ProcessEnv) => string | null;
}

const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(SESSION_ID_RE, "expected a session id")
  .describe("Local session id to share or manage.");

const shareStartInput = z
  .object({
    sessionId: sessionIdSchema,
    accessTier: z
      .enum(SESSION_SHARE_ACCESS_TIERS)
      .optional()
      .describe("Access tier: 'link' (zero sign-in), 'link_signin' (link + OpenScout sign-in), or 'signin_only' (internal inbox invite, requires recipientEmail). Defaults to 'link'."),
    recipientEmail: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .optional()
      .describe("Recipient email address. Required for 'signin_only', optional for 'link_signin', omitted for 'link'."),
    includeEarlier: z
      .boolean()
      .optional()
      .describe("Include earlier transcript turns (default false: new messages from now on)."),
    allowGuestQuestions: z
      .boolean()
      .optional()
      .describe("Allow guests to point at a turn and ask the host a question inline (default false; guests never message the agent directly)."),
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("Optional human-readable title for the shared session."),
  })
  .strict();

const shareStopInput = z
  .object({
    sessionId: sessionIdSchema,
  })
  .strict();

const shareQuestionsInput = z
  .object({
    sessionId: sessionIdSchema,
    allow: z.boolean().describe("Whether guests may point at turns and ask the host inline questions."),
  })
  .strict();

const shareDecideInput = z
  .object({
    sessionId: sessionIdSchema,
    questionId: z.string().trim().min(1).max(128).describe("Guest question id (e.g. gq_...)."),
    decision: z.enum(["forward", "dismiss", "save_draft"]).describe("Host decision for this guest question."),
  })
  .strict();

type ShareStartInput = z.infer<typeof shareStartInput>;
type ShareStopInput = z.infer<typeof shareStopInput>;
type ShareQuestionsInput = z.infer<typeof shareQuestionsInput>;
type ShareDecideInput = z.infer<typeof shareDecideInput>;

function normalizeStartArgs(input: ShareStartInput) {
  const accessTier: SessionShareAccessTier = input.accessTier ?? (input.recipientEmail ? "link_signin" : "link");
  const recipientEmail = input.recipientEmail?.trim().toLowerCase();
  if (recipientEmail && !EMAIL_RE.test(recipientEmail)) {
    throw new ExecuteOperationError("invalid_args", "session.share.start: recipientEmail must be a valid email address", {
      field: "recipientEmail",
    });
  }
  if (accessTier === "signin_only" && !recipientEmail) {
    throw new ExecuteOperationError("invalid_args", "session.share.start: signin_only requires recipientEmail", {
      field: "recipientEmail",
    });
  }
  if (accessTier === "link" && recipientEmail) {
    throw new ExecuteOperationError("invalid_args", "session.share.start: link tier does not take recipientEmail; use link_signin or signin_only", {
      field: "recipientEmail",
    });
  }
  const includeEarlier = input.includeEarlier === true;
  const allowGuestQuestions = input.allowGuestQuestions === true;
  const payload: Record<string, unknown> = {
    sessionId: input.sessionId,
    action: "start",
    includeEarlier,
    ...(allowGuestQuestions ? { allowGuestQuestions: true } : {}),
    ...(input.title ? { title: input.title } : {}),
  };
  if (accessTier === "link") {
    payload.linkOnly = true;
  } else if (accessTier === "signin_only") {
    payload.recipientEmail = recipientEmail;
    payload.signInOnly = true;
  } else if (recipientEmail) {
    payload.recipientEmail = recipientEmail;
  } else {
    payload.linkOnly = true;
    payload.requireSignIn = true;
  }
  return {
    accessTier,
    recipientEmail,
    includeEarlier,
    allowGuestQuestions,
    title: input.title,
    payload,
  };
}

function mapAppShareError(status: number, body: { error?: string; message?: string }): ExecuteOperationError {
  const code = body.error;
  if (code === "team_not_connected") {
    return new ExecuteOperationError("conflict", "Scout isn't connected to a team account yet. Open Scout and sign in under Account / Team.");
  }
  if (code === "recipient_changed") {
    return new ExecuteOperationError("conflict", "This session is already shared with a different audience. Stop sharing before changing access.");
  }
  if (code === "invalid_recipient_email" || code === "invalid_session" || code === "invalid_question_id") {
    return new ExecuteOperationError("invalid_args", body.message ?? `session share refused (${code})`);
  }
  if (code === "question_not_found" || status === 404) {
    return new ExecuteOperationError("not_found", body.message ?? "Session share route or question not found. Make sure the Scout app is up to date.");
  }
  if (status === 409) {
    return new ExecuteOperationError("conflict", body.message ?? `Session share conflict (${code ?? "conflict"}).`);
  }
  return new ExecuteOperationError("conflict", body.message ?? `Could not update session share (${code ?? `HTTP ${status}`}).`);
}

export async function callLocalSessionShareApp(
  payload: Record<string, unknown>,
  deps: SessionShareExecuteDeps = {},
): Promise<SessionShareStatusResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  const port = env.OPENSCOUT_WEB_PORT?.trim() || String((deps.resolvePort ?? resolveWebPort)());
  const token = (deps.readToken ?? readWebAuthToken)(env);
  const response = await fetchImpl(`http://127.0.0.1:${port}/api/team/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!response) {
    throw new ExecuteOperationError("conflict", "The Scout app isn't running on this computer. Open it and try again.");
  }
  const body = (await response.json().catch(() => ({}))) as SessionShareStatusResult & { error?: string; message?: string };
  if (!response.ok) {
    throw mapAppShareError(response.status, body);
  }
  return body;
}

export function createSessionShareExecuteOperations(
  deps: SessionShareExecuteDeps = {},
): ExecuteOperation<any, any, any>[] {
  const start: ExecuteOperation<ShareStartInput, Record<string, unknown>, SessionShareStatusResult> = {
    id: "session.share.start",
    summary: "Share a local session via link, link_signin, or signin_only (with optional inline guest point-and-ask).",
    access: "agent",
    inputSchema: shareStartInput,
    preview: (input) => {
      const plan = normalizeStartArgs(input);
      return {
        action: "start",
        sessionId: input.sessionId,
        accessTier: plan.accessTier,
        ...(plan.recipientEmail ? { recipientEmail: plan.recipientEmail } : {}),
        includeEarlier: plan.includeEarlier,
        allowGuestQuestions: plan.allowGuestQuestions,
        ...(plan.title ? { title: plan.title } : {}),
        capabilities: plan.allowGuestQuestions ? ["view", "ask_host"] : ["view"],
      };
    },
    execute: (input) => {
      const plan = normalizeStartArgs(input);
      return callLocalSessionShareApp(plan.payload, deps);
    },
  };

  const stop: ExecuteOperation<ShareStopInput, Record<string, unknown>, SessionShareStatusResult> = {
    id: "session.share.stop",
    summary: "Stop sharing a local session and immediately revoke guest access.",
    access: "agent",
    inputSchema: shareStopInput,
    preview: (input) => ({
      action: "stop",
      sessionId: input.sessionId,
      effect: "Guests lose access at once and the local session publisher stops.",
    }),
    execute: (input) => callLocalSessionShareApp({ sessionId: input.sessionId, action: "stop" }, deps),
  };

  const questions: ExecuteOperation<ShareQuestionsInput, Record<string, unknown>, SessionShareStatusResult> = {
    id: "session.share.questions",
    summary: "Enable or disable inline guest point-and-ask on an active shared session.",
    access: "agent",
    inputSchema: shareQuestionsInput,
    preview: (input) => ({
      action: "setGuestQuestions",
      sessionId: input.sessionId,
      allowGuestQuestions: input.allow,
    }),
    execute: (input) =>
      callLocalSessionShareApp(
        { sessionId: input.sessionId, action: "setGuestQuestions", allowGuestQuestions: input.allow },
        deps,
      ),
  };

  const decide: ExecuteOperation<ShareDecideInput, Record<string, unknown>, SessionShareStatusResult> = {
    id: "session.share.decide",
    summary: "Forward, dismiss, or save as private draft a guest question on a shared session (operator only).",
    access: "operator",
    inputSchema: shareDecideInput,
    preview: (input) => ({
      action: input.decision === "forward" ? "forwardQuestion" : input.decision === "dismiss" ? "dismissQuestion" : "saveQuestionDraft",
      sessionId: input.sessionId,
      questionId: input.questionId,
      decision: input.decision,
    }),
    execute: (input) =>
      callLocalSessionShareApp(
        {
          sessionId: input.sessionId,
          questionId: input.questionId,
          action: input.decision === "forward" ? "forwardQuestion" : input.decision === "dismiss" ? "dismissQuestion" : "saveQuestionDraft",
        },
        deps,
      ),
  };

  return [start, stop, questions, decide];
}
