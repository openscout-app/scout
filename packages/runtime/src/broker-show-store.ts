import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CHECKPOINT_SCHEMA,
  CHECKPOINT_SHOW_MEDIA_TYPE,
  SHOW_ID_PATTERN,
  SHOW_LIMITS,
  serializeCheckpoint,
  validateCheckpoint,
  type RedactedScoutShow,
  type ScoutCheckpoint,
  type ScoutShow,
  type ScoutShowRevision,
  type ScoutShowTombstone,
  type ScoutShowVisibilityResult,
  type ShowAudience,
} from "@openscout/protocol";
import { execSystemFile } from "./system-probes/exec.js";

export class ShowError extends Error {
  constructor(message: string, readonly status = 400, readonly detail?: string) { super(message); }
}

export interface CommitShowInput {
  path: string;
  currentDirectory: string;
  agentId: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  harness?: string;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
  packetId?: string;
  packetIndex?: number;
  requestId?: string;
}

export interface CommitShowPacketInput {
  paths: string[];
  currentDirectory: string;
  agentId: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  harness?: string;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
  requestId?: string;
}

export interface CommitCheckpointShowInput {
  checkpoint: ScoutCheckpoint;
  paths?: string[];
  currentDirectory: string;
  agentId: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  harness?: string;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
  requestId?: string;
}

export interface ShowDetail {
  show: ScoutShow;
  revisions: ScoutShow[];
  packet: ScoutShow[];
  removed: boolean;
}

// One publication is one card, including any attachments. The next publication
// of the same source gets a new key, even when it shares the same itemId.
function publicationKey(show: ScoutShow): string {
  return show.packetId ?? show.id;
}

// Check both lexical and resolved paths: a harmless symlink must not launder a secret.
export function assertShowPath(path: string): void {
  const parts = resolve(path).toLowerCase().split(/[\\/]/);
  const name = basename(path);
  const part = parts.find(p => /^(\.env[^/]*|\.git|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.config|\.codex|\.claude|\.gemini|\.kimi-code|\.openscout|\.scout|keys?|keychains?|\.credentials|\.secrets|\.docker|credentials?|secrets?|sessions|transcripts|\.local|\.opencode|\.pi|\.grok|node_modules)$/.test(p));
  const forbiddenName = /(?:^|[._-])(?:credentials?|secrets?|tokens?)(?:[._-]|$)/i.test(name)
    || /\.(?:pem|key|p12|pfx|keystore)$/i.test(path)
    || /^(?:id_rsa|id_ed25519|id_dsa|id_ecdsa|authorized_keys|known_hosts|\.npmrc|\.netrc|\.pypirc)$/i.test(name);
  if (part !== undefined || forbiddenName) {
    // The code stays the error. The detail says which part of the caller's own path matched,
    // and leads with the code because some callers print the detail in place of the error.
    throw new ShowError(
      "show_path_forbidden",
      403,
      `show_path_forbidden: Scout refuses to publish this path because "${part ?? name}" marks it as credentials, keys, session data, tool configuration or a dependency folder. If the file is none of those, save it under a different path and show that.`,
    );
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  try { return (await execSystemFile("git", args, { cwd, timeoutMs: 2000 })).stdout.trim(); }
  catch { return ""; }
}

const FULL_GIT_OID_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

/** The caller's checkout: linked worktrees join their main project root. */
export async function resolveShowWorkspace(currentDirectory: string): Promise<{
  cwd: string;
  worktree: string;
  projectRoot: string;
  branch?: string;
  revision?: ScoutShowRevision;
  inGit: boolean;
}> {
  const cwd = await realpath(currentDirectory);
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const worktree = top || cwd;
  const common = top ? await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) : "";
  const projectRoot = common ? await realpath(dirname(common)) : worktree;
  let revision: ScoutShowRevision | undefined;
  if (top) {
    const head = await git(worktree, ["rev-parse", "--verify", "HEAD"]);
    if (FULL_GIT_OID_PATTERN.test(head)) {
      const status = await git(worktree, ["status", "--porcelain=v1", "--untracked-files=all"]);
      revision = { head, dirty: status.length > 0 };
    }
  }
  return {
    cwd,
    worktree,
    projectRoot,
    branch: top ? (await git(cwd, ["symbolic-ref", "--short", "HEAD"])) || undefined : undefined,
    ...(revision ? { revision } : {}),
    inGit: Boolean(top),
  };
}

function normalizeOptionalText(value: string | undefined, max: number, errorCode: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max) throw new ShowError(errorCode);
  return trimmed;
}

function normalizeQuestions(questions: string[] | undefined): string[] | undefined {
  if (!questions || questions.length === 0) return undefined;
  const cleaned: string[] = [];
  for (const raw of questions) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > SHOW_LIMITS.questionCharacters) throw new ShowError("show_question_too_long");
    cleaned.push(trimmed);
  }
  if (cleaned.length > SHOW_LIMITS.maxQuestions) throw new ShowError("show_too_many_questions");
  return cleaned.length > 0 ? cleaned : undefined;
}

type ShowDirStamp = {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

function sameDirStamp(a: ShowDirStamp | null, b: ShowDirStamp | null): boolean {
  return a !== null && b !== null && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

const SHOW_DISK_READ_CONCURRENCY = 32;

export class BrokerShowStore {
  private busy = false;
  private listeners = new Set<(record: ScoutShow) => void>();
  private visibilityListeners = new Set<(record: ScoutShow, removed: boolean) => void>();
  private cached: ScoutShow[] | null = null;
  private cachedById: Map<string, ScoutShow> | null = null;
  private cachedStamp: ShowDirStamp | null = null;
  private loadPromise: Promise<ScoutShow[]> | null = null;
  private cacheEpoch = 0;
  constructor(readonly directory: string, readonly nodeId: string, readonly limits: { fileBytes: number; storeBytes: number; records: number } = SHOW_LIMITS) {}
  subscribe(listener: (record: ScoutShow) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  subscribeVisibility(listener: (record: ScoutShow, removed: boolean) => void): () => void {
    this.visibilityListeners.add(listener);
    return () => { this.visibilityListeners.delete(listener); };
  }
  private async readDirStamp(): Promise<ShowDirStamp | null> {
    try {
      const info = await stat(this.directory, { bigint: true });
      return { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  private async loadRecordsFromDisk(): Promise<ScoutShow[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const files = await readdir(this.directory);
    const jsonFiles = files.filter(f => /^[a-f0-9-]+\.json$/.test(f));
    const records: ScoutShow[] = [];
    const concurrency = Math.min(SHOW_DISK_READ_CONCURRENCY, jsonFiles.length);
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (nextIndex < jsonFiles.length) {
          const file = jsonFiles[nextIndex++]!;
          try { records.push(JSON.parse(await readFile(join(this.directory, file), "utf8")) as ScoutShow); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
      }),
    );
    return records.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }
  private async recordCommitted(victims: readonly ScoutShow[], record: ScoutShow): Promise<void> {
    this.cacheEpoch += 1;
    this.loadPromise = null;
    if (this.cached) {
      const victimIds = victims.length > 0 ? new Set(victims.map(v => v.id)) : null;
      const next = victimIds ? this.cached.filter(r => !victimIds.has(r.id)) : [...this.cached];
      next.push(record);
      next.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      this.cached = next;
      if (this.cachedById) {
        if (victimIds) {
          for (const id of victimIds) this.cachedById.delete(id);
        }
        this.cachedById.set(record.id, record);
      }
      this.cachedStamp = await this.readDirStamp();
    } else {
      this.cachedStamp = null;
    }
  }
  private async records(): Promise<ScoutShow[]> {
    const currentStamp = await this.readDirStamp();
    if (currentStamp === null) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const createdStamp = await this.readDirStamp();
      this.cacheEpoch += 1;
      this.loadPromise = null;
      this.cached = [];
      this.cachedById = new Map();
      this.cachedStamp = createdStamp;
      return this.cached;
    }
    if (this.cached !== null && sameDirStamp(this.cachedStamp, currentStamp)) {
      return this.cached;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }
    const startedEpoch = this.cacheEpoch;
    const pending = (async () => {
      const loaded = await this.loadRecordsFromDisk();
      const stampAfter = await this.readDirStamp();
      if (this.cacheEpoch === startedEpoch) {
        if (sameDirStamp(currentStamp, stampAfter)) {
          this.cached = loaded;
          this.cachedById = new Map(loaded.map(r => [r.id, r]));
          this.cachedStamp = stampAfter;
        } else {
          this.cached = null;
          this.cachedById = null;
          this.cachedStamp = null;
        }
      }
      return loaded;
    })();
    this.loadPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.loadPromise === pending) this.loadPromise = null;
    }
  }
  // Keep list visibility separate from immutable snapshots and their byte store.
  // A sibling file survives both staging sweeps, including on older runtimes,
  // and its atomic replacement doesn't invalidate the snapshot directory cache.
  private get removedPath(): string {
    return join(dirname(this.directory), `${basename(this.directory)}.removed.json`);
  }
  private async removedKeys(): Promise<Set<string>> {
    try {
      const keys: unknown = JSON.parse(await readFile(this.removedPath, "utf8"));
      if (Array.isArray(keys) && keys.every(key => typeof key === "string" && SHOW_ID_PATTERN.test(key))) return new Set(keys);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    }
    throw new ShowError("show_visibility_unavailable", 503);
  }
  async setRemoved(id: string, removed: boolean, dryRun = false): Promise<ScoutShowVisibilityResult> {
    if (this.busy) throw new ShowError("show_busy_retry", 409);
    this.busy = true;
    try {
      const key = publicationKey(await this.get(id));
      // Never write a damaged packet key that would make the next list unreadable.
      if (!SHOW_ID_PATTERN.test(key)) throw new ShowError("show_visibility_unavailable", 503);
      const records = await this.records();
      const affected = records.filter(r => publicationKey(r) === key);
      const count = affected.length;
      if (!count) throw new ShowError("show_not_found", 404);
      const keys = await this.removedKeys();
      const changed = keys.has(key) !== removed;
      if (changed && !dryRun) {
        if (removed) keys.add(key);
        else keys.delete(key);
        // Forget evicted publications when the next visibility change is saved.
        const retained = new Set(records.map(publicationKey));
        const next = [...keys].filter(k => retained.has(k));
        const temp = `${this.removedPath}.${randomUUID()}.tmp`;
        try {
          await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
          await rename(temp, this.removedPath);
        } catch {
          await rm(temp, { force: true }).catch(() => {});
          throw new ShowError("show_visibility_unavailable", 503);
        }
        // Emit only after the list can observe the rename. Each file in
        // a packet can match a different project, path or session filter.
        for (const record of affected) {
          for (const listener of this.visibilityListeners) {
            try { listener(record, removed); } catch { /* isolate subscribers */ }
          }
        }
      }
      return { id, removed, count, changed, dryRun };
    } finally {
      this.busy = false;
    }
  }
  async list(projectRoot: string, since = 0, removed = false): Promise<ScoutShow[]> {
    const root = await realpath(projectRoot);
    return (await this.listAll(since, removed)).filter(r => r.projectRoot === root);
  }
  /** Every project's visible (or only removed) shows after `since`, oldest first. */
  async listAll(since = 0, removed = false): Promise<ScoutShow[]> {
    const [all, keys] = await Promise.all([this.records(), this.removedKeys()]);
    return all.filter(r => r.createdAt > since && keys.has(publicationKey(r)) === removed);
  }
  /** Lineage is evidence about retained snapshots, not a view of the gallery. */
  async listForFlight(flightId: string): Promise<ScoutShow[]> {
    return (await this.records()).filter(r => r.flightId === flightId);
  }
  async get(id: string): Promise<ScoutShow> {
    if (!SHOW_ID_PATTERN.test(id)) throw new ShowError("show_not_found", 404);
    if (this.cachedById !== null && this.cachedStamp !== null) {
      const currentStamp = await this.readDirStamp();
      if (sameDirStamp(this.cachedStamp, currentStamp)) {
        const hit = this.cachedById.get(id);
        if (!hit) throw new ShowError("show_not_found", 404);
        return hit;
      }
    }
    try { return JSON.parse(await readFile(join(this.directory, `${id}.json`), "utf8")); }
    catch { throw new ShowError("show_not_found", 404); }
  }
  /** Fetch one show with all retained revisions of its item and sibling exhibits of its packet. */
  async detail(id: string): Promise<ShowDetail> {
    const detail = await this.snapshotDetail(id);
    const removed = (await this.removedKeys()).has(publicationKey(detail.show));
    return { ...detail, removed };
  }
  // Idempotent publication retries only need the original snapshots, not list state.
  private async snapshotDetail(id: string): Promise<Omit<ShowDetail, "removed">> {
    const show = await this.get(id);
    const all = await this.records();
    const revisions = all.filter(r => r.itemId === show.itemId);
    let packet: ScoutShow[];
    if (show.packetId) {
      const siblings = all.filter(r => r.packetId === show.packetId);
      const latestByItem = new Map<string, ScoutShow>();
      for (const sibling of siblings) latestByItem.set(sibling.itemId, sibling);
      packet = [...latestByItem.values()].sort(
        (a, b) => (a.packetIndex ?? 0) - (b.packetIndex ?? 0) || a.createdAt - b.createdAt,
      );
    } else {
      packet = [show];
    }
    return { show, revisions: revisions.length > 0 ? revisions : [show], packet };
  }
  /** Read an immutable provenance tombstone retained after a superseded Show payload was evicted. */
  async tombstone(id: string): Promise<ScoutShowTombstone | null> {
    if (!SHOW_ID_PATTERN.test(id)) return null;
    try {
      return JSON.parse(await readFile(join(this.directory, `${id}.tombstone.json`), "utf8")) as ScoutShowTombstone;
    } catch {
      return null;
    }
  }
  /**
   * Scoped single-revision Show view stripping absolute host paths
   * (`projectRoot`, `worktree`, `sourcePath`, `requestPath`), sibling packet
   * exhibits, and prior revisions.
   */
  async redactedVersion(id: string): Promise<RedactedScoutShow> {
    const show = await this.get(id);
    const rel = relative(show.worktree, show.sourcePath);
    const safeRelativePath =
      rel && !rel.startsWith("..") && !isAbsolute(rel)
        ? rel.split(sep).join("/")
        : basename(show.sourcePath);
    return {
      id: show.id,
      itemId: show.itemId,
      sha256: show.sha256,
      agentId: show.agentId,
      ...(show.sessionId ? { sessionId: show.sessionId } : {}),
      ...(show.flightId ? { flightId: show.flightId } : {}),
      ...(show.invocationId ? { invocationId: show.invocationId } : {}),
      ...(show.harness ? { harness: show.harness } : {}),
      nodeId: show.nodeId,
      ...(show.branch ? { branch: show.branch } : {}),
      ...(show.revision ? { revision: show.revision } : {}),
      relativePath: safeRelativePath,
      kind: show.kind,
      mediaType: show.mediaType,
      byteSize: show.byteSize,
      ...(show.title ? { title: show.title } : {}),
      ...(show.caption !== undefined ? { caption: show.caption } : {}),
      ...(show.questions ? { questions: show.questions } : {}),
      ...(show.audience ? { audience: show.audience } : {}),
      createdAt: show.createdAt,
    };
  }
  blobPath(id: string): string { return join(this.directory, `${id}.blob`); }
  async show(input: CommitShowInput): Promise<ScoutShow> {
    return (await this.showRequest(input)).show;
  }
  /**
   * `replayed` is true when the caller's `requestId` already made a show: that
   * show is returned and nothing is copied. The same request id with another
   * path or caption is refused, so a retry cannot quietly change content.
   */
  showRequest(input: CommitShowInput): Promise<{ show: ScoutShow; replayed: boolean }> {
    if (this.busy) return Promise.reject(new ShowError("show_busy_retry", 409));
    this.busy = true;
    return this.commit(input).finally(() => { this.busy = false; });
  }
  async showPacket(input: CommitShowPacketInput): Promise<{ show: ScoutShow; shows: ScoutShow[]; replayed: boolean }> {
    if (!input.paths.length) throw new ShowError("invalid_show_request");
    if (input.paths.length > SHOW_LIMITS.maxPacketFiles) throw new ShowError("show_packet_too_large");
    if (this.busy) throw new ShowError("show_busy_retry", 409);
    this.busy = true;
    try {
      const packetId = input.paths.length > 1 ? randomUUID() : undefined;
      const shows: ScoutShow[] = [];
      let replayed = false;
      for (let index = 0; index < input.paths.length; index++) {
        const result = await this.commit({
          path: input.paths[index]!,
          currentDirectory: input.currentDirectory,
          agentId: input.agentId,
          sessionId: input.sessionId,
          flightId: input.flightId,
          invocationId: input.invocationId,
          harness: input.harness,
          title: input.title,
          caption: index === 0 ? input.caption : undefined,
          questions: index === 0 ? input.questions : undefined,
          audience: input.audience,
          packetId,
          packetIndex: packetId ? index : undefined,
          requestId: index === 0 ? input.requestId : undefined,
        });
        if (index === 0 && result.replayed) {
          replayed = true;
          const detail = await this.snapshotDetail(result.show.id);
          return { show: detail.show, shows: detail.packet, replayed: true };
        }
        shows.push(result.show);
      }
      return { show: shows[0]!, shows, replayed };
    } finally {
      this.busy = false;
    }
  }
  async showCheckpoint(input: CommitCheckpointShowInput): Promise<{ show: ScoutShow; shows: ScoutShow[]; replayed: boolean }> {
    const validated = validateCheckpoint(input.checkpoint);
    if (!validated.ok) throw new ShowError("invalid_checkpoint_manifest", 400);
    const assetPaths = input.paths ?? [];
    if (1 + assetPaths.length > SHOW_LIMITS.maxPacketFiles) throw new ShowError("show_packet_too_large");
    if (this.busy) throw new ShowError("show_busy_retry", 409);
    this.busy = true;
    try {
      const callerWorkspace = await resolveShowWorkspace(input.currentDirectory);
      // Preflight every attached asset path before committing the inline checkpoint so
      // an invalid or escaping attachment never leaves a partial packet behind.
      for (const rawPath of assetPaths) {
        const lexical = resolve(input.currentDirectory, rawPath);
        assertShowPath(lexical);
        const resolved = await realpath(lexical);
        assertShowPath(resolved);
        const rel = relative(callerWorkspace.worktree, resolved);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          throw new ShowError("show_outside_worktree", 403);
        }
      }
      const packetId = assetPaths.length > 0 ? randomUUID() : undefined;
      const manifestResult = await this.commitInlineCheckpoint(validated.checkpoint, callerWorkspace, {
        agentId: input.agentId,
        sessionId: input.sessionId,
        ...(input.flightId ? { flightId: input.flightId } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
        harness: input.harness,
        title: input.title,
        caption: input.caption,
        questions: input.questions,
        audience: input.audience,
        packetId,
        packetIndex: packetId ? 0 : undefined,
        requestId: input.requestId,
      });
      if (manifestResult.replayed) {
        const detail = await this.snapshotDetail(manifestResult.show.id);
        return { show: detail.show, shows: detail.packet, replayed: true };
      }
      const shows: ScoutShow[] = [manifestResult.show];
      for (let index = 0; index < assetPaths.length; index++) {
        const assetResult = await this.commit({
          path: assetPaths[index]!,
          currentDirectory: input.currentDirectory,
          agentId: input.agentId,
          sessionId: input.sessionId,
          flightId: input.flightId,
          invocationId: input.invocationId,
          harness: input.harness,
          title: input.title,
          audience: input.audience,
          packetId,
          packetIndex: index + 1,
        });
        shows.push(assetResult.show);
      }
      return { show: shows[0]!, shows, replayed: false };
    } finally {
      this.busy = false;
    }
  }
  private async commitInlineCheckpoint(
    checkpoint: ScoutCheckpoint,
    workspace: { worktree: string; projectRoot: string; branch?: string },
    input: {
      agentId: string;
      sessionId?: string;
      harness?: string;
      title?: string;
      caption?: string;
      questions?: string[];
      audience?: ShowAudience;
      packetId?: string;
      packetIndex?: number;
      requestId?: string;
      flightId?: string;
      invocationId?: string;
    },
  ): Promise<{ show: ScoutShow; replayed: boolean }> {
    const title = normalizeOptionalText(input.title, SHOW_LIMITS.titleCharacters, "show_title_too_long");
    if (input.caption && input.caption.length > SHOW_LIMITS.captionCharacters) throw new ShowError("show_caption_too_long");
    if (input.requestId !== undefined && (!input.requestId.trim() || input.requestId.length > SHOW_LIMITS.requestIdCharacters)) {
      throw new ShowError("invalid_show_request_id");
    }
    const questions = normalizeQuestions(input.questions);
    const serialized = Buffer.from(serializeCheckpoint(checkpoint), "utf8");
    const maxManifestBytes = Math.min(this.limits.fileBytes, SHOW_LIMITS.inlineManifestBytes);
    if (serialized.byteLength > maxManifestBytes) throw new ShowError("show_file_too_large", 413);
    const sha256 = createHash("sha256").update(serialized).digest("hex");
    const virtualSourcePath = "checkpoint.json";
    const records = await this.records();
    const earlier = input.requestId === undefined
      ? undefined
      : records.find(r => r.requestId === input.requestId && r.agentId === input.agentId);
    if (earlier) {
      if (earlier.mediaType !== CHECKPOINT_SHOW_MEDIA_TYPE || earlier.sha256 !== sha256 || earlier.caption !== input.caption) {
        throw new ShowError("show_request_id_reused_with_other_content", 409);
      }
      return { show: earlier, replayed: true };
    }
    const live = new Set(records.flatMap(r => [`${r.id}.json`, `${r.id}.blob`]));
    for (const file of await readdir(this.directory)) {
      if (!live.has(file) && !file.endsWith(".tombstone.json")) await rm(join(this.directory, file), { force: true });
    }
    const id = randomUUID();
    const temporary = join(this.directory, `${id}.tmp`);
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        await output.writeFile(serialized);
        await output.sync();
      } finally {
        await output.close();
      }
      const itemId = createHash("sha256")
        .update(JSON.stringify([workspace.projectRoot, workspace.worktree, CHECKPOINT_SCHEMA, checkpoint.subject.head]))
        .digest("hex");
      const previous = records.filter(r => r.itemId === itemId).at(-1);
      const newest = new Map(records.map(r => [r.itemId, r.id]));
      const victims: ScoutShow[] = [];
      let total = records.reduce((sum, r) => sum + r.byteSize, 0) + serialized.byteLength;
      let count = records.length + 1;
      for (const r of records) {
        if (total <= this.limits.storeBytes && count <= this.limits.records) break;
        if (newest.get(r.itemId) === r.id) continue;
        victims.push(r); total -= r.byteSize; count--;
      }
      if (total > this.limits.storeBytes || count > this.limits.records) throw new ShowError("show_store_full_newest_protected", 507);
      const record: ScoutShow = {
        id,
        itemId,
        ...(previous ? { supersedes: previous.id } : {}),
        agentId: input.agentId,
        sessionId: input.sessionId,
        ...(input.flightId ? { flightId: input.flightId } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
        harness: input.harness,
        nodeId: this.nodeId,
        projectRoot: workspace.projectRoot,
        worktree: workspace.worktree,
        branch: checkpoint.subject.branch ?? workspace.branch,
        revision: { head: checkpoint.subject.head, dirty: checkpoint.subject.dirty },
        sourcePath: virtualSourcePath,
        kind: "document",
        mediaType: CHECKPOINT_SHOW_MEDIA_TYPE,
        byteSize: serialized.byteLength,
        sha256,
        ...(title ? { title } : {}),
        ...(input.caption !== undefined ? { caption: input.caption } : {}),
        ...(questions ? { questions } : {}),
        ...(input.audience ? { audience: input.audience } : {}),
        ...(input.packetId ? { packetId: input.packetId, packetIndex: input.packetIndex ?? 0 } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId, requestPath: virtualSourcePath } : {}),
        createdAt: Math.max(Date.now(), (records.at(-1)?.createdAt ?? 0) + 1),
      };
      for (const r of victims) { await rm(join(this.directory, `${r.id}.json`), { force: true }); await rm(this.blobPath(r.id), { force: true }); }
      await rename(temporary, this.blobPath(id));
      const metadata = join(this.directory, `${id}.pending`);
      await writeFile(metadata, JSON.stringify(record), { mode: 0o600 });
      await rename(metadata, join(this.directory, `${id}.json`));
      await this.recordCommitted(victims, record);
      for (const listener of this.listeners) { try { listener(record); } catch {} }
      return { show: record, replayed: false };
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async commit(input: CommitShowInput): Promise<{ show: ScoutShow; replayed: boolean }> {
    const title = normalizeOptionalText(input.title, SHOW_LIMITS.titleCharacters, "show_title_too_long");
    if (input.caption && input.caption.length > SHOW_LIMITS.captionCharacters) throw new ShowError("show_caption_too_long");
    if (input.requestId !== undefined && (!input.requestId.trim() || input.requestId.length > SHOW_LIMITS.requestIdCharacters)) throw new ShowError("invalid_show_request_id");
    const questions = normalizeQuestions(input.questions);
    const lexical = resolve(input.currentDirectory, input.path);
    const records = await this.records();
    // A request id is scoped to the agent that sent it. An evicted show is gone,
    // so a retry after its eviction makes a new version.
    const earlier = input.requestId === undefined ? undefined : records.find(r => r.requestId === input.requestId && r.agentId === input.agentId);
    if (earlier) {
      if ((earlier.requestPath ?? earlier.sourcePath) !== lexical || earlier.caption !== input.caption) throw new ShowError("show_request_id_reused_with_other_content", 409);
      return { show: earlier, replayed: true };
    }
    assertShowPath(lexical);
    const sourcePath = await realpath(lexical);
    assertShowPath(sourcePath);
    const callerWorkspace = await resolveShowWorkspace(input.currentDirectory);
    // Only files in the caller's workspace; arbitrary host file disclosure is not this verb.
    const rel = relative(callerWorkspace.worktree, sourcePath);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ShowError("show_outside_worktree", 403);
    // When called from a multi-repo parent folder outside Git, attribute the show to the
    // containing child Git repo while still keeping containment inside callerWorkspace.worktree.
    let { worktree, projectRoot, branch, revision } = callerWorkspace;
    if (!callerWorkspace.inGit) {
      const targetWorkspace = await resolveShowWorkspace(dirname(sourcePath));
      if (targetWorkspace.inGit) {
        const targetRel = relative(callerWorkspace.worktree, targetWorkspace.worktree);
        if (targetRel !== ".." && !targetRel.startsWith(`..${sep}`) && !isAbsolute(targetRel)) {
          worktree = targetWorkspace.worktree;
          projectRoot = targetWorkspace.projectRoot;
          branch = targetWorkspace.branch;
          revision = targetWorkspace.revision;
        }
      }
    }
    // Recover uncommitted files from interrupted writes. Preserve immutable tombstones alongside live files.
    const live = new Set(records.flatMap(r => [`${r.id}.json`, `${r.id}.blob`]));
    for (const file of await readdir(this.directory)) {
      if (!live.has(file) && !file.endsWith(".tombstone.json")) await rm(join(this.directory, file), { force: true });
    }
    const id = randomUUID();
    const temporary = join(this.directory, `${id}.tmp`);
    const handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let byteSize = 0;
    const hash = createHash("sha256");
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new ShowError("show_requires_regular_file");
      if (before.nlink > 1) throw new ShowError("show_hardlink_forbidden", 403);
      if (before.size > this.limits.fileBytes) throw new ShowError("show_file_too_large", 413);
      const output = await open(temporary, "wx", 0o600);
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          byteSize += bytesRead;
          if (byteSize > this.limits.fileBytes) throw new ShowError("show_file_too_large", 413);
          const chunk = buffer.subarray(0, bytesRead); hash.update(chunk);
          await output.writeFile(chunk);
        }
        await output.sync();
      } finally { await output.close(); }
      assertShowPath(await realpath(lexical));
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new ShowError("show_source_changed_retry", 409);
      const itemId = createHash("sha256").update(JSON.stringify([projectRoot, worktree, sourcePath])).digest("hex");
      const previous = records.filter(r => r.itemId === itemId).at(-1);
      const newest = new Map(records.map(r => [r.itemId, r.id]));
      const victims: ScoutShow[] = [];
      let total = records.reduce((sum, r) => sum + r.byteSize, 0) + byteSize;
      let count = records.length + 1;
      for (const r of records) {
        if (total <= this.limits.storeBytes && count <= this.limits.records) break;
        if (newest.get(r.itemId) === r.id) continue;
        victims.push(r); total -= r.byteSize; count--;
      }
      if (total > this.limits.storeBytes || count > this.limits.records) throw new ShowError("show_store_full_newest_protected", 507);
      const extension = extname(sourcePath).toLowerCase();
      const mediaType = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html", ".svg": "image/svg+xml", ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".diff": "text/plain", ".patch": "text/plain", ".log": "text/plain", ".json": "application/json", ".yaml": "text/yaml", ".yml": "text/yaml", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".rtf": "application/rtf", ".odt": "application/vnd.oasis.opendocument.text" } as Record<string, string>)[extension] || "application/octet-stream";
      const record: ScoutShow = {
        id,
        itemId,
        ...(previous ? { supersedes: previous.id } : {}),
        agentId: input.agentId,
        sessionId: input.sessionId,
        ...(input.flightId ? { flightId: input.flightId } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
        harness: input.harness,
        nodeId: this.nodeId,
        projectRoot,
        worktree,
        branch,
        ...(revision ? { revision } : {}),
        sourcePath,
        kind: mediaType.startsWith("image/") ? "image" : mediaType.startsWith("video/") ? "video" : mediaType.startsWith("text/") || mediaType === "application/pdf" || [".json", ".docx", ".xlsx", ".pptx", ".rtf", ".odt"].includes(extension) ? "document" : "other",
        mediaType,
        byteSize,
        sha256: hash.digest("hex"),
        ...(title ? { title } : {}),
        ...(input.caption !== undefined ? { caption: input.caption } : {}),
        ...(questions ? { questions } : {}),
        ...(input.audience ? { audience: input.audience } : {}),
        ...(input.packetId ? { packetId: input.packetId, packetIndex: input.packetIndex ?? 0 } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId, requestPath: lexical } : {}),
        createdAt: Math.max(Date.now(), (records.at(-1)?.createdAt ?? 0) + 1),
      };
      // Admission is complete. Retain immutable provenance tombstones before evicting superseded blobs.
      const evictedAt = Date.now();
      for (const r of victims) {
        const tombstone: ScoutShowTombstone = {
          id: r.id,
          itemId: r.itemId,
          sha256: r.sha256,
          agentId: r.agentId,
          ...(r.sessionId ? { sessionId: r.sessionId } : {}),
          ...(r.flightId ? { flightId: r.flightId } : {}),
          ...(r.invocationId ? { invocationId: r.invocationId } : {}),
          nodeId: r.nodeId,
          createdAt: r.createdAt,
          evictedAt,
        };
        const tombTmp = join(this.directory, `${r.id}.tombstone.pending`);
        await writeFile(tombTmp, JSON.stringify(tombstone), { mode: 0o600 });
        await rename(tombTmp, join(this.directory, `${r.id}.tombstone.json`));
        await rm(join(this.directory, `${r.id}.json`), { force: true });
        await rm(this.blobPath(r.id), { force: true });
      }
      await rename(temporary, this.blobPath(id));
      const metadata = join(this.directory, `${id}.pending`);
      await writeFile(metadata, JSON.stringify(record), { mode: 0o600 });
      await rename(metadata, join(this.directory, `${id}.json`));
      await this.recordCommitted(victims, record);
      for (const listener of this.listeners) { try { listener(record); } catch {} }
      return { show: record, replayed: false };
    } finally { await handle.close(); await rm(temporary, { force: true }); }
  }
}
