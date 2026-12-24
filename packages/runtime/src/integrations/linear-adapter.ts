import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { resolveOpenScoutStateDirectory } from "../support-paths.js";
import { z } from "zod";

/**
 * Linear pull adapter for the core runtime.
 *
 * Linear stays the authority for its issues and comments. This adapter reads
 * them over GraphQL on demand and projects them into `scout.coordination/v1`
 * view shapes. It keeps:
 *
 * - no SQLite mirror, no persisted comment bodies, no Spine message or work
 *   import, and no invented sequence numbers;
 * - one volatile in-memory TTL cache, bounded in size. A failed read leaves
 *   the cache at once, and `refresh: true` bypasses it;
 * - for direct comments, a durable ledger of the operation fingerprint, the
 *   target, the outcome and the confirmed remote ID. Never the body. An
 *   ambiguous post is never retried automatically.
 *
 * Web and other clients read through this module; core never imports them.
 */

// Structural copies of the `scout.coordination/v1` view fields this adapter
// fills. They match the protocol's coordination contract field for field.
export type LinearCoordinationBase = {
  ref: string;
  source: "linear";
  authorityNodeId: null;
  reach: "outside";
  authority: "external";
  executionMode: null;
  version: string;
  updatedAt: number;
  actions: ("open" | "read")[];
  stale: boolean;
};
export type LinearExternalRef = {
  provider: "linear"; kind: "workspace" | "team" | "issue" | "comment";
  id: string; key?: string; url?: string;
};
export type LinearBridgeView = LinearCoordinationBase & {
  title: string; instance: string; state: "current" | "stale" | "offline" | "partial";
  observedAt: number | null; reason?: string; externalRefs: LinearExternalRef[];
};
export type LinearChatView = LinearCoordinationBase & {
  title: string; conversationId: string; lastMessageRef: string | null;
  readSeq: null; unread: null; externalRefs: LinearExternalRef[];
};
export type LinearItemView = LinearCoordinationBase & {
  title: string; group: "yours" | "working" | "blocked" | "done";
  state: null; sourceState: string; acceptanceState: null;
  ownerId: null; nextMoveOwnerId: null; parentRef?: string; chatRef: string;
  showRefs: string[]; evidenceRefs: string[]; unmetNeeds: string[]; loopTargets: string[];
  externalRefs: LinearExternalRef[];
};

export type LinearUser = { id: string; name: string };
export type LinearIssue = {
  id: string; identifier: string; title: string; url: string; priority: number | null;
  createdAt: string; updatedAt: string;
  state: { name: string; type: string } | null;
  assignee: LinearUser | null;
  team: { id: string; key: string; name: string } | null;
  parentId: string | null;
};
/** Comment bodies live only in the volatile cache and the caller's hands. */
export type LinearComment = {
  id: string; issueId: string; body: string; url: string | null; createdAt: string; updatedAt: string;
  parentId: string | null; user: LinearUser | null;
};
export type LinearPage<T> = { items: T[]; next: string | null };
export type LinearReadOptions = { refresh?: boolean };

export type LinearCommentOutcome = "pending" | "confirmed" | "failed" | "unknown";
export type LinearCommentLedgerEntry = {
  operationFingerprint: string; targetIssueId: string; parentCommentId?: string;
  outcome: LinearCommentOutcome; confirmedRemoteId?: string;
};
/** Where comment outcomes are tracked. The default uses instance-local SQLite. */
export type LinearCommentLedger = {
  get(fingerprint: string): LinearCommentLedgerEntry | undefined;
  /** Store or replace an entry. Return false when the ledger cannot hold it. */
  put(entry: LinearCommentLedgerEntry, keyDigest?: string, expected?: "pending" | "unknown"): boolean;
};
export type LinearCommentResult =
  | { outcome: "confirmed"; remoteId: string; replayed: boolean; entry: LinearCommentLedgerEntry }
  | { outcome: "failed"; reason: string; entry: LinearCommentLedgerEntry }
  | { outcome: "unknown"; replayed: boolean; reason: string; entry: LinearCommentLedgerEntry }
  | { outcome: "in_flight"; entry: LinearCommentLedgerEntry };

export type LinearAdapterOptions = {
  /** The full Authorization header value: an API key, or `Bearer <token>` for OAuth. */
  authorization: () => string | Promise<string>;
  /** A stable label for this Linear workspace, used in refs. */
  instance?: string;
  /** The operator's Linear user ID. Their open assigned issues group as "yours". */
  viewerId?: string;
  endpoint?: string;
  fetch?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  requestTimeoutMs?: number;
  ledger?: LinearCommentLedger;
  ledgerPath?: string;
};

export class LinearAdapterError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message); }
}

const DEFAULT_ENDPOINT = "https://api.linear.app/graphql";
const user = z.object({ id: z.string(), name: z.string() }).nullable().optional();
const issueNode = z.object({
  id: z.string().min(1), identifier: z.string(), title: z.string(), url: z.string(),
  priority: z.number().nullable().optional(), createdAt: z.string(), updatedAt: z.string(),
  state: z.object({ name: z.string(), type: z.string() }).nullable().optional(),
  assignee: user,
  team: z.object({ id: z.string(), key: z.string(), name: z.string() }).nullable().optional(),
  parent: z.object({ id: z.string() }).nullable().optional(),
});
const commentNode = z.object({
  id: z.string().min(1), body: z.string(), url: z.string().nullable().optional(), createdAt: z.string(), updatedAt: z.string(),
  parent: z.object({ id: z.string() }).nullable().optional(), user,
});
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() });
const issuesData = z.object({ issues: z.object({ nodes: z.array(issueNode), pageInfo }) });
const issueData = z.object({ issue: issueNode.nullable() });
const commentsData = z.object({ issue: z.object({ comments: z.object({ nodes: z.array(commentNode), pageInfo }) }).nullable() });
const commentCreateData = z.object({ commentCreate: z.object({ success: z.boolean(), comment: z.object({ id: z.string().min(1) }).nullable().optional() }).nullable() });

const ISSUE_FIELDS = "id identifier title url priority createdAt updatedAt state { name type } assignee { id name } team { id key name } parent { id }";
const ISSUES_QUERY = `query ScoutLinearIssues($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } }
}`;
const ISSUE_QUERY = `query ScoutLinearIssue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`;
const COMMENTS_QUERY = `query ScoutLinearComments($id: String!, $first: Int!, $after: String) {
  issue(id: $id) { comments(first: $first, after: $after) { nodes { id body url createdAt updatedAt parent { id } user { id name } } pageInfo { hasNextPage endCursor } } }
}`;
const COMMENT_CREATE = `mutation ScoutLinearCommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id } }
}`;

/** Bounded volatile cache of in-flight and settled reads. */
class VolatileCache {
  private readonly entries = new Map<string, { expiresAt: number; value: Promise<unknown> }>();
  constructor(private readonly ttlMs: number, private readonly maxEntries: number, private readonly now: () => number) {}
  get size() { return this.entries.size; }
  read<T>(key: string, refresh: boolean, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && !refresh && hit.expiresAt > this.now()) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value as Promise<T>;
    }
    const entry = { expiresAt: this.now() + this.ttlMs, value: load() as Promise<unknown> };
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    entry.value.catch(() => { if (this.entries.get(key) === entry) this.entries.delete(key); });
    return entry.value as Promise<T>;
  }
  clear() { this.entries.clear(); }
}

// A crash after the claim leaves a blocking pending row. Never expire a claim
// based on age: the remote mutation might already have landed.
class SqliteLinearCommentLedger implements LinearCommentLedger {
  constructor(private readonly workspace: string, private readonly path?: string) {}

  private use<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    const path = this.path ?? join(resolveOpenScoutStateDirectory(), "linear-comments.sqlite");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openControlPlaneSqliteDatabase(path, { create: true });
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS linear_comments (
        workspace TEXT NOT NULL, key_digest TEXT NOT NULL, fingerprint TEXT NOT NULL,
        outcome TEXT NOT NULL, entry TEXT NOT NULL,
        PRIMARY KEY(workspace,key_digest), UNIQUE(workspace,fingerprint))`);
      return fn(db);
    } finally { db.close?.(); }
  }

  get(fingerprint: string): LinearCommentLedgerEntry | undefined {
    return this.use(db => {
      const row = db.query<{ entry: string }>("SELECT entry FROM linear_comments WHERE workspace=?1 AND fingerprint=?2")
        .get(this.workspace, fingerprint);
      return row ? JSON.parse(row.entry) : undefined;
    });
  }

  put(entry: LinearCommentLedgerEntry, keyDigest?: string, expected?: "pending" | "unknown"): boolean {
    return this.use(db => {
      const args = [this.workspace, entry.operationFingerprint, entry.outcome, JSON.stringify(entry)];
      const changed = entry.outcome === "pending"
        ? db.query(`INSERT INTO linear_comments (workspace,fingerprint,outcome,entry,key_digest)
            VALUES (?1,?2,?3,?4,?5) ON CONFLICT(workspace,key_digest) DO UPDATE SET
            outcome='pending',entry=excluded.entry WHERE fingerprint=excluded.fingerprint AND outcome='failed'
            RETURNING fingerprint`).get(...args, keyDigest)
        : db.query(`UPDATE linear_comments SET outcome=?3,entry=?4 WHERE workspace=?1 AND fingerprint=?2
            AND outcome=?5 RETURNING fingerprint`).get(...args, expected ?? "pending");
      if (!changed) throw new LinearAdapterError("linear_comment_conflict", "Linear comment key already claimed or settled.", 409);
      return true;
    });
  }
}

/** Explicit volatile ledger for isolated callers. Settled entries make room; open ones never do. */
export class InMemoryLinearCommentLedger implements LinearCommentLedger {
  private readonly entries = new Map<string, LinearCommentLedgerEntry>();
  constructor(private readonly maxEntries = 1000) {}
  get size() { return this.entries.size; }
  get(fingerprint: string) {
    const entry = this.entries.get(fingerprint);
    return entry && { ...entry };
  }
  put(entry: LinearCommentLedgerEntry): boolean {
    if (!this.entries.has(entry.operationFingerprint) && this.entries.size >= this.maxEntries) {
      // An unknown or pending entry is the only guard against a duplicate post,
      // so it is never evicted. Confirmed and failed entries can go, oldest first.
      const evictable = [...this.entries.values()].find(e => e.outcome === "confirmed" || e.outcome === "failed");
      if (!evictable) return false;
      this.entries.delete(evictable.operationFingerprint);
    }
    this.entries.set(entry.operationFingerprint, { ...entry });
    return true;
  }
}

export function linearRef(instance: string, kind: string, id: string): string {
  return Buffer.from(JSON.stringify(["linear", instance, kind, id])).toString("base64url");
}
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}
function time(value: string) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
function cap(value: string, max = 512) {
  return value.length > max ? value.slice(0, max) : value;
}
/**
 * The fingerprint covers the caller's operation key and everything that makes
 * the post what it is, so the body is identified without being kept.
 */
export function linearCommentFingerprint(input: { operationKey: string; issueId: string; parentCommentId?: string; body: string }): string {
  return digest(["linear.commentCreate/1", input.operationKey, input.issueId, input.parentCommentId ?? null, digest(input.body)]);
}

function decode<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new LinearAdapterError("linear_unexpected_reply", "Linear's reply did not have the expected shape.");
  return parsed.data;
}
function issueOf(node: z.infer<typeof issueNode>): LinearIssue {
  return {
    id: node.id, identifier: node.identifier, title: node.title, url: node.url, priority: node.priority ?? null,
    createdAt: node.createdAt, updatedAt: node.updatedAt, state: node.state ?? null, assignee: node.assignee ?? null,
    team: node.team ?? null, parentId: node.parent?.id ?? null,
  };
}
function commentOf(issueId: string, node: z.infer<typeof commentNode>): LinearComment {
  return {
    id: node.id, issueId, body: node.body, url: node.url ?? null, createdAt: node.createdAt, updatedAt: node.updatedAt,
    parentId: node.parent?.id ?? null, user: node.user ?? null,
  };
}

export class LinearAdapter {
  readonly instance: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache: VolatileCache;
  private readonly ledger: LinearCommentLedger;
  private lastObservedAt: number | null = null;
  private lastError: string | undefined;

  constructor(private readonly options: LinearAdapterOptions) {
    this.instance = options.instance ?? "linear";
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.requestTimeoutMs ?? 15_000;
    this.cache = new VolatileCache(options.cacheTtlMs ?? 30_000, Math.max(1, options.cacheMaxEntries ?? 256), this.now);
    this.ledger = options.ledger ?? new SqliteLinearCommentLedger(this.instance, options.ledgerPath);
  }

  get cacheSize() { return this.cache.size; }

  listIssues(input: { teamId?: string; first?: number; after?: string } & LinearReadOptions = {}): Promise<LinearPage<LinearIssue>> {
    const variables = { first: Math.min(Math.max(1, input.first ?? 50), 100), after: input.after ?? null,
      filter: input.teamId ? { team: { id: { eq: input.teamId } } } : null };
    return this.cache.read(JSON.stringify(["issues", variables]), Boolean(input.refresh), async () => {
      const data = decode(issuesData, await this.graphql(ISSUES_QUERY, variables));
      return { items: data.issues.nodes.map(issueOf), next: data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor ?? null : null };
    });
  }

  getIssue(issueId: string, options: LinearReadOptions = {}): Promise<LinearIssue | null> {
    return this.cache.read(JSON.stringify(["issue", issueId]), Boolean(options.refresh), async () => {
      const data = decode(issueData, await this.graphql(ISSUE_QUERY, { id: issueId }));
      return data.issue ? issueOf(data.issue) : null;
    });
  }

  listComments(issueId: string, input: { first?: number; after?: string } & LinearReadOptions = {}): Promise<LinearPage<LinearComment>> {
    const variables = { id: issueId, first: Math.min(Math.max(1, input.first ?? 50), 100), after: input.after ?? null };
    return this.cache.read(JSON.stringify(["comments", variables]), Boolean(input.refresh), async () => {
      const data = decode(commentsData, await this.graphql(COMMENTS_QUERY, variables));
      if (!data.issue) throw new LinearAdapterError("linear_issue_not_found", "Linear has no issue with this ID.", 404);
      const page = data.issue.comments;
      return { items: page.nodes.map(node => commentOf(issueId, node)), next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor ?? null : null };
    });
  }

  /** The bridge row: how current this adapter's view of Linear is. */
  bridge(): LinearBridgeView {
    const state = this.lastError ? (this.lastObservedAt ? "stale" : "offline") : "current";
    const view: LinearBridgeView = {
      ...this.base("workspace", this.instance, this.lastObservedAt ?? 0), stale: state !== "current",
      title: "Linear", instance: this.instance, state, observedAt: this.lastObservedAt,
      ...(this.lastError ? { reason: this.lastError } : {}),
      externalRefs: [{ provider: "linear", kind: "workspace", id: this.instance }],
    };
    return this.versioned(view);
  }

  item(issue: LinearIssue): LinearItemView {
    const type = issue.state?.type ?? "unknown";
    const done = type === "completed" || type === "canceled";
    const group = done ? "done" : this.options.viewerId && issue.assignee?.id === this.options.viewerId ? "yours" : "working";
    const view: LinearItemView = {
      ...this.base("issue", issue.id, time(issue.updatedAt)),
      title: cap(`${issue.identifier} ${issue.title}`), group, state: null, sourceState: cap(issue.state?.name ?? type, 128),
      acceptanceState: null, ownerId: null, nextMoveOwnerId: null,
      ...(issue.parentId ? { parentRef: linearRef(this.instance, "issue", issue.parentId) } : {}),
      chatRef: linearRef(this.instance, "issue-comments", issue.id),
      showRefs: [], evidenceRefs: [issue.url], unmetNeeds: [], loopTargets: [],
      externalRefs: [
        { provider: "linear", kind: "issue", id: issue.id, key: issue.identifier, url: issue.url },
        ...(issue.team ? [{ provider: "linear" as const, kind: "team" as const, id: issue.team.id, key: issue.team.key }] : []),
      ],
    };
    return this.versioned(view);
  }

  /** An issue's comment thread as a chat. Only the newest comment's ref, never its body. */
  chat(issue: LinearIssue, comments: LinearComment[]): LinearChatView {
    const newest = comments.reduce<LinearComment | undefined>((a, c) => !a || time(c.createdAt) >= time(a.createdAt) ? c : a, undefined);
    const updatedAt = Math.max(time(issue.updatedAt), ...comments.map(c => time(c.updatedAt)));
    const view: LinearChatView = {
      ...this.base("issue-comments", issue.id, updatedAt), title: cap(`${issue.identifier} ${issue.title}`),
      conversationId: linearRef(this.instance, "issue-comments", issue.id),
      lastMessageRef: newest ? linearRef(this.instance, "comment", newest.id) : null, readSeq: null, unread: null,
      externalRefs: [
        { provider: "linear", kind: "issue", id: issue.id, key: issue.identifier, url: issue.url },
        ...(newest ? [{ provider: "linear" as const, kind: "comment" as const, id: newest.id, ...(newest.url ? { url: newest.url } : {}) }] : []),
      ],
    };
    return this.versioned(view);
  }

  /**
   * Post one comment. A replay of the same operation returns the recorded
   * outcome without posting. An unknown outcome stays unknown until
   * `reconcileComment`; only a definite failure may be posted again.
   */
  async postLinearComment(input: { operationKey: string; issueId: string; body: string; parentCommentId?: string }): Promise<LinearCommentResult> {
    input = { ...input };
    if (!input.operationKey?.trim() || !input.issueId || !input.body.trim()) {
      throw new LinearAdapterError("invalid_linear_comment", "A Linear comment needs an operation key, an issue ID and a body.", 400);
    }
    const operationFingerprint = linearCommentFingerprint(input);
    const prior = this.ledger.get(operationFingerprint);
    if (prior?.outcome === "confirmed") return { outcome: "confirmed", remoteId: prior.confirmedRemoteId!, replayed: true, entry: prior };
    if (prior?.outcome === "unknown") return { outcome: "unknown", replayed: true, reason: "A previous attempt is ambiguous. Reconcile it before posting again.", entry: prior };
    if (prior?.outcome === "pending") return { outcome: "in_flight", entry: prior };

    const base = { operationFingerprint, targetIssueId: input.issueId, ...(input.parentCommentId ? { parentCommentId: input.parentCommentId } : {}) };
    const pending: LinearCommentLedgerEntry = { ...base, outcome: "pending" };
    if (!this.ledger.put(pending, digest(input.operationKey))) {
      throw new LinearAdapterError("linear_comment_ledger_full", "Too many Linear comments are unresolved. Reconcile them before posting more.", 503);
    }
    const settle = (entry: LinearCommentLedgerEntry) => { this.ledger.put(entry); return entry; };
    let authorization: string;
    try {
      authorization = await this.credentials();
    } catch {
      return { outcome: "failed", reason: "Linear credentials are missing or invalid.", entry: settle({ ...base, outcome: "failed" }) };
    }
    let response: Response;
    try {
      response = await this.send(authorization, COMMENT_CREATE, { input: { issueId: input.issueId, body: input.body, ...(input.parentCommentId ? { parentId: input.parentCommentId } : {}) } });
    } catch {
      // Linear may have received the request; a retry could post twice.
      return { outcome: "unknown", replayed: false, reason: "Linear request failed.", entry: settle({ ...base, outcome: "unknown" }) };
    }
    if (!response.ok) {
      // 4xx is a definite refusal. 5xx and anything else may have taken effect.
      const definite = response.status >= 400 && response.status < 500 && response.status !== 408;
      const reason = `Linear answered HTTP ${response.status}.`;
      return definite
        ? { outcome: "failed", reason, entry: settle({ ...base, outcome: "failed" }) }
        : { outcome: "unknown", replayed: false, reason, entry: settle({ ...base, outcome: "unknown" }) };
    }
    let body: unknown;
    try { body = await response.json(); } catch {
      return { outcome: "unknown", replayed: false, reason: "Linear's reply was unreadable.", entry: settle({ ...base, outcome: "unknown" }) };
    }
    const envelope = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }).safeParse(body);
    const created = envelope.success ? commentCreateData.safeParse(envelope.data.data) : undefined;
    const result = created?.success ? created.data.commentCreate : null;
    if (result?.success && result.comment?.id) {
      this.cache.clear();
      const remoteId = result.comment.id;
      return { outcome: "confirmed", remoteId, replayed: false, entry: settle({ ...base, outcome: "confirmed", confirmedRemoteId: remoteId }) };
    }
    // A GraphQL request error carries no `data`: the mutation never ran. An
    // explicit `success: false` is a refusal too. Execution errors may have
    // taken effect, so they stay unknown.
    const requestError = envelope.success && !("data" in (body as object)) && Boolean(envelope.data.errors?.length);
    if (requestError || result?.success === false) {
      return { outcome: "failed", reason: "Linear refused the comment.", entry: settle({ ...base, outcome: "failed" }) };
    }
    return { outcome: "unknown", replayed: false, reason: "Linear's reply did not confirm the comment.", entry: settle({ ...base, outcome: "unknown" }) };
  }

  /** Explicit recovery after someone checked Linear for the ambiguous comment. */
  reconcileComment(operationFingerprint: string, resolution: { posted: true; remoteId: string } | { posted: false }): LinearCommentLedgerEntry {
    const entry = this.ledger.get(operationFingerprint);
    if (!entry) throw new LinearAdapterError("linear_comment_not_found", "No Linear comment attempt has this fingerprint.", 404);
    if (entry.outcome === "confirmed") {
      if (resolution.posted && resolution.remoteId === entry.confirmedRemoteId) return entry;
      throw new LinearAdapterError("linear_comment_conflict", "This Linear comment is already confirmed.", 409);
    }
    if (entry.outcome !== "unknown") throw new LinearAdapterError("linear_comment_not_unknown", "Only an unknown Linear comment can be reconciled.", 409);
    const next: LinearCommentLedgerEntry = resolution.posted
      ? { ...entry, outcome: "confirmed", confirmedRemoteId: resolution.remoteId }
      : { ...entry, outcome: "failed" };
    this.ledger.put(next, undefined, "unknown");
    return next;
  }

  commentAttempt(operationFingerprint: string): LinearCommentLedgerEntry | undefined {
    return this.ledger.get(operationFingerprint);
  }

  private base(kind: string, id: string, updatedAt: number): LinearCoordinationBase {
    return { ref: linearRef(this.instance, kind, id), source: "linear", authorityNodeId: null, reach: "outside",
      authority: "external", executionMode: null, version: "", updatedAt, actions: ["open", "read"], stale: false };
  }

  private versioned<T extends LinearCoordinationBase>(view: T): T {
    view.version = digest({ ...view, version: "" });
    return view;
  }

  private async credentials(): Promise<string> {
    try {
      const value = await this.options.authorization();
      if (typeof value === "string" && /^(?:lin_api_[a-z0-9_-]+|Bearer [a-z0-9._~+/-]+=*)$/i.test(value)) return value;
    } catch { /* provider errors can contain the credential itself */ }
    throw new LinearAdapterError("linear_auth", "Linear credentials are missing or invalid.", 401);
  }

  private async send(authorization: string, query: string, variables: Record<string, unknown>): Promise<Response> {
    return this.fetchImpl(this.endpoint, {
      method: "POST", headers: { "content-type": "application/json", authorization },
      body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    try {
      const authorization = await this.credentials();
      const response = await this.send(authorization, query, variables).catch(() => {
        throw new LinearAdapterError("linear_unreachable", "Linear could not be read.");
      });
      if (!response.ok) throw new LinearAdapterError("linear_http_error", `Linear answered HTTP ${response.status}.`, response.status);
      let payload: unknown;
      try { payload = await response.json(); } catch {
        throw new LinearAdapterError("linear_unexpected_reply", "Linear's reply was unreadable.");
      }
      const body = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }).parse(payload);
      if (body.errors?.length) throw new LinearAdapterError("linear_graphql_error", "Linear refused the query.");
      this.lastObservedAt = this.now();
      this.lastError = undefined;
      return body.data;
    } catch (error) {
      this.lastError = error instanceof LinearAdapterError ? error.message : "Linear could not be read.";
      throw error instanceof LinearAdapterError ? error : new LinearAdapterError("linear_unreachable", "Linear could not be read.");
    }
  }
}
