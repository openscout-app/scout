/**
 * Preview, run and read back a play.
 *
 * A run is one parent Work record plus one ordinary ask for each participant,
 * all with the same brief string. A Work panel is not used: it adds a line to
 * each prompt that numbers and labels the workers, which would tell a
 * participant that others were asked and make the prompts differ.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { flightSessionTrace, type WorkItemRecord } from "@openscout/protocol";

import type { ScoutAskCommand, ScoutAskReceipt } from "../broker/ask-types.ts";
import { parsePlay, PlayError, sha256Hex, type PlayDocument } from "./document.ts";
import { freezeBrief, type FrozenBrief, type FrozenInput } from "./render.ts";
import { resolvePlayParticipants, type PlayParticipantPreview, type PlayTarget, type ResolvedPlayParticipant } from "./resolve.ts";
import type { PlayRuntime } from "./runtime.ts";

export interface PlayPreview {
  readonly schema: "scout.play-preview/v1";
  readonly play: { readonly name: string; readonly description?: string; readonly path: string; readonly sha256: string };
  readonly role?: { readonly name: string; readonly path: string; readonly sha256: string };
  readonly inputs: readonly FrozenInput[];
  readonly brief: { readonly text: string; readonly sha256: string };
  /** The folder a fresh session starts in. */
  readonly project: string;
  readonly participants: readonly PlayParticipantPreview[];
  /** True when every participant is available. A run needs all of them. */
  readonly runnable: boolean;
  readonly warnings: readonly string[];
  /** Covers the play, role, inputs, brief, project and resolved participants. */
  readonly previewSha256: string;
}

export interface PreparedPlay {
  readonly preview: PlayPreview;
  /**
   * Titles each ask. It comes from the brief, because the play's name or a
   * label would tell one participant about the others.
   */
  readonly askTitle: string;
  readonly document: PlayDocument;
  readonly targets: readonly (PlayTarget | null)[];
}

/** What a run was asked to do. Written once, before anything is sent. */
export interface PlayReceipt {
  readonly schema: "scout.play-run/v1";
  readonly name: string;
  readonly playPath: string;
  readonly playSha256: string;
  readonly playSnapshot: string;
  readonly rolePath?: string;
  readonly roleSha256?: string;
  readonly inputs: readonly FrozenInput[];
  readonly brief: string;
  readonly briefSha256: string;
  readonly previewSha256: string;
  readonly project: string;
  readonly requestId: string;
  readonly participants: readonly PlayParticipantPreview[];
}

export type PlayParticipantState = "unconfirmed" | "not_sent" | "running" | "completed" | "failed";

export interface PlayParticipantRun {
  readonly label: string;
  readonly state: PlayParticipantState;
  readonly workId?: string;
  readonly invocationId?: string;
  readonly flightId?: string;
  readonly session?: string;
  readonly harness?: string;
  readonly model?: string;
  /** The current step, or why it failed. */
  readonly detail?: string;
}

export interface PlayStatus {
  readonly schema: "scout.play-status/v1";
  readonly workId: string;
  readonly name: string;
  /** `complete` only when every participant answered. */
  readonly outcome: "running" | "complete" | "incomplete";
  readonly summary: string;
  readonly briefSha256: string;
  readonly participants: readonly (PlayParticipantRun & { readonly answer?: string })[];
  /** Input files whose content no longer matches the run. */
  readonly changedInputs: readonly string[];
}

const PLAY_METADATA = "play";
const PLAY_RUN_METADATA = "playRun";

function previewFingerprint(preview: Omit<PlayPreview, "previewSha256" | "schema" | "runnable" | "warnings">): string {
  return sha256Hex(JSON.stringify([
    "scout.play-preview/v1",
    preview.play.sha256,
    preview.role?.sha256 ?? null,
    preview.brief.sha256,
    preview.inputs.map((input) => [input.name, input.file?.sha256 ?? null]),
    preview.project,
    // Live states such as busy or idle are left out: they may change before the run.
    preview.participants.map((participant) => [
      participant.label, participant.reference, participant.continuity.requested,
      participant.attribution.harness, participant.attribution.model, participant.attribution.session,
    ]),
  ]));
}

function warningsFor(document: PlayDocument, brief: FrozenBrief): string[] {
  const words = new Set(brief.text.toLowerCase().split(/[^a-z0-9_-]+/u));
  const giveaways = [...document.participants.map((participant) => participant.label), "participant", "participants"];
  return giveaways
    .filter((word) => words.has(word.toLowerCase()))
    .map((word) => `The brief says "${word}". Everyone asked reads it, so it may tell them that others were asked.`);
}

export async function preparePlay(
  options: { playPath: string; cwd: string; project: string; set: Readonly<Record<string, string>>; callerSessionId?: string },
  runtime: PlayRuntime,
): Promise<PreparedPlay> {
  const bytes = await readFile(options.playPath).catch((error: NodeJS.ErrnoException) => {
    throw new PlayError(error.code === "ENOENT" ? `There is no play at ${options.playPath}.` : `Scout cannot read ${options.playPath}: ${error.message}`);
  });
  const document = parsePlay(bytes);
  const brief = await freezeBrief(document, options);
  const resolved: ResolvedPlayParticipant[] = await resolvePlayParticipants(document.participants, runtime, options);
  const base = {
    play: {
      name: document.name,
      ...(document.description ? { description: document.description } : {}),
      path: options.playPath,
      sha256: document.sha256,
    },
    ...(brief.role ? { role: { name: brief.role.name, path: brief.role.path, sha256: brief.role.sha256 } } : {}),
    inputs: brief.inputs,
    brief: { text: brief.text, sha256: brief.sha256 },
    project: options.project,
    participants: resolved.map((entry) => entry.preview),
  };
  return {
    document,
    askTitle: brief.title,
    targets: resolved.map((entry) => entry.target),
    preview: {
      schema: "scout.play-preview/v1",
      ...base,
      runnable: resolved.every((entry) => entry.preview.available),
      warnings: warningsFor(document, brief),
      previewSha256: previewFingerprint(base),
    },
  };
}

/** Refuses a run that no longer matches what the caller previewed. */
export function assertExpectedPreview(preview: PlayPreview, expected: string): void {
  const given = expected.trim().toLowerCase();
  if (given === preview.previewSha256) return;
  if (given === preview.play.sha256 || given === preview.brief.sha256) {
    throw new PlayError(`--expect takes the preview hash, which also covers the role, inputs and participants: ${preview.previewSha256}. Nothing was sent.`);
  }
  throw new PlayError(
    `The play, its role, an input or a participant changed since that preview. Expected ${given}, now ${preview.previewSha256}. Nothing was sent. Run --dry-run again.`,
  );
}

function runRecordId(senderId: string, requestId: string): string {
  return `work-play-${sha256Hex(JSON.stringify([senderId, requestId])).slice(0, 32)}`;
}

function receiptOf(record: WorkItemRecord): PlayReceipt | null {
  const receipt = record.metadata?.[PLAY_METADATA] as PlayReceipt | undefined;
  return receipt?.schema === "scout.play-run/v1" ? receipt : null;
}

function runOf(record: WorkItemRecord): readonly PlayParticipantRun[] {
  const run = record.metadata?.[PLAY_RUN_METADATA] as { participants?: PlayParticipantRun[] } | undefined;
  return Array.isArray(run?.participants) ? run.participants : [];
}

function refusalText(receipt: ScoutAskReceipt): string {
  return receipt.error?.message ?? receipt.next?.reason ?? `Scout did not accept the ask (${receipt.state}).`;
}

export type PlaySender = Pick<ScoutAskCommand,
  "requesterSessionId" | "replyToSessionId" | "replyToSessionHarness" | "currentDirectory"> & { readonly senderId: string };

export interface PlayRunResult {
  readonly schema: "scout.play-run-result/v1";
  readonly workId: string;
  readonly requestId: string;
  readonly name: string;
  readonly briefSha256: string;
  readonly previewSha256: string;
  /** False when a participant was refused. The run is then incomplete. */
  readonly accepted: boolean;
  readonly participants: readonly PlayParticipantRun[];
  readonly warnings: readonly string[];
}

export async function runPlay(
  prepared: PreparedPlay,
  runtime: PlayRuntime,
  options: { sender: PlaySender; requestId?: string; now?: () => number },
): Promise<PlayRunResult> {
  const { preview, document, targets } = prepared;
  const blocked = preview.participants.find((participant) => !participant.available);
  if (blocked) throw new PlayError(`${blocked.label} is not available. ${blocked.reason ?? ""} Nothing was sent.`.replace(/\s+/gu, " "));

  const now = options.now ?? Date.now;
  const { senderId } = options.sender;
  const requestId = options.requestId ?? `play-${randomUUID()}`;
  const workId = runRecordId(senderId, requestId);
  const existing = options.requestId ? await runtime.readWork(workId) : null;
  const earlier = existing ? receiptOf(existing) : null;
  if (earlier && earlier.previewSha256 !== preview.previewSha256) {
    throw new PlayError(`Request ${requestId} already ran a different version of this play (${workId}). Nothing was sent. Use a new request id.`);
  }

  if (!existing) {
    const at = now();
    const receipt: PlayReceipt = {
      schema: "scout.play-run/v1",
      name: document.name,
      playPath: preview.play.path,
      playSha256: preview.play.sha256,
      playSnapshot: document.source,
      ...(preview.role ? { rolePath: preview.role.path, roleSha256: preview.role.sha256 } : {}),
      inputs: preview.inputs,
      brief: preview.brief.text,
      briefSha256: preview.brief.sha256,
      previewSha256: preview.previewSha256,
      project: preview.project,
      requestId,
      participants: preview.participants,
    };
    const title = `Play: ${document.name}`;
    // Record the intent first, so a run that stops halfway can still be found.
    await runtime.createWork({
      id: workId,
      kind: "work_item",
      title,
      summary: document.description ?? prepared.askTitle,
      state: "working",
      acceptanceState: "none",
      createdById: senderId,
      requestedById: senderId,
      ownerId: senderId,
      nextMoveOwnerId: senderId,
      labels: ["play"],
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      metadata: { source: "scout-play", [PLAY_METADATA]: receipt },
    }, {
      id: `evt-${workId}-created`,
      recordId: workId,
      recordKind: "work_item",
      kind: "created",
      actorId: senderId,
      at,
      summary: title,
      metadata: { source: "scout-play" },
    });
  }

  const sent = new Map(existing ? runOf(existing).filter((run) => run.flightId).map((run) => [run.label, run]) : []);
  const participants: PlayParticipantRun[] = [];
  let refused = false;
  let uncertain = false;
  for (const [index, participant] of preview.participants.entries()) {
    const already = sent.get(participant.label);
    if (already) { participants.push(already); continue; }
    // Every participant is required. After one refusal the rest cannot
    // complete the play, so do not spend them.
    if (uncertain) {
      participants.push({ label: participant.label, state: "not_sent", detail: "Waiting for confirmation of an earlier dispatch." });
      continue;
    }
    if (refused) { participants.push({ label: participant.label, state: "not_sent", detail: "Not sent, because another participant was refused." }); continue; }
    const run = await askParticipant(participant.label, targets[index]!);
    uncertain ||= run.state === "unconfirmed";
    refused ||= run.state === "not_sent";
    participants.push(run);
  }

  const warnings: string[] = [];
  await runtime.updateWork({
    workId,
    actorId: senderId,
    source: "scout-play",
    metadata: { [PLAY_RUN_METADATA]: { participants } },
    eventSummary: uncertain ? "Dispatch unconfirmed" : refused ? "A participant was refused" : `Sent to ${participants.length} participants`,
  }).catch((error: unknown) => {
    warnings.push(`The asks were sent, but Scout could not save their ids (${error instanceof Error ? error.message : String(error)}). Run the same command with --request-id ${requestId}; it does not send twice.`);
  });
  return {
    schema: "scout.play-run-result/v1",
    workId,
    requestId,
    name: document.name,
    briefSha256: preview.brief.sha256,
    previewSha256: preview.previewSha256,
    accepted: !refused && !uncertain,
    participants,
    warnings,
  };

  async function askParticipant(label: string, target: PlayTarget): Promise<PlayParticipantRun> {
    const command: ScoutAskCommand = {
      ...options.sender,
      ...(target.kind === "session" ? { to: target.to } : {
        runtimeProfile: target.profile,
        projectPath: preview.project,
        session: "new" as const,
        // Pin what the preview showed, so a later catalog change cannot move it.
        ...(target.model ? { model: target.model } : {}),
      }),
      requestId: `play-ask-${sha256Hex(JSON.stringify([workId, label])).slice(0, 40)}`,
      task: { version: 1 },
      senderResolution: "exact",
      body: preview.brief.text,
      workItem: { title: prepared.askTitle, parentId: workId },
      replyMode: "notify",
      source: "scout-play",
    };
    try {
      const receipt = await runtime.ask(command);
      if (!receipt.ok) return { label, state: "not_sent", detail: refusalText(receipt) };
      if (!receipt.ids.flightId) return { label, state: "unconfirmed", detail: `Missing flight ID. Retry with --request-id ${requestId}.` };
      return {
        label,
        state: "running",
        flightId: receipt.ids.flightId,
        ...(receipt.ids.invocationId ? { invocationId: receipt.ids.invocationId } : {}),
        ...(receipt.ids.workId ? { workId: receipt.ids.workId } : {}),
        ...(target.kind === "session" ? { session: target.sessionId } : {}),
      };
    } catch (error) {
      return { label, state: "unconfirmed", detail: `${error instanceof Error ? error.message : String(error)}. Retry with --request-id ${requestId}.` };
    }
  }
}

async function readParticipant(run: PlayParticipantRun, runtime: PlayRuntime, expected: PlayParticipantPreview): Promise<PlayParticipantRun & { answer?: string }> {
  if (!run.flightId) return run;
  const found = await runtime.flight({ flightId: run.flightId, ...(run.invocationId ? { invocationId: run.invocationId } : {}) });
  if (!found) return { ...run, state: "running", detail: "Scout has no record of this task yet." };
  const { flight, answer } = found;
  const trace = flightSessionTrace(flight).at(-1);
  const model = trace?.executionResolution?.model;
  const seen = {
    label: run.label,
    flightId: flight.id,
    invocationId: flight.invocationId,
    ...(run.workId ? { workId: run.workId } : {}),
    ...(run.session ?? trace?.sessionId ? { session: run.session ?? trace!.sessionId } : {}),
    ...(trace?.harness ?? run.harness ? { harness: trace?.harness ?? run.harness } : {}),
    ...(model?.observed ?? model?.resolved ?? run.model ? { model: model?.observed ?? model?.resolved ?? run.model } : {}),
  };
  if (flight.state === "completed") {
    const planned = expected.attribution.model;
    if (model?.drift === "mismatch" || (planned && model?.observed && planned !== model.observed)) {
      return { ...seen, state: "failed", ...(answer ? { answer } : {}),
        detail: `Model mismatch. Expected ${planned ?? model?.requested ?? model?.resolved}, observed ${model?.observed ?? "unknown"}.` };
    }
    return answer
      ? { ...seen, state: "completed", answer }
      : { ...seen, state: "failed", detail: "Ended without an answer." };
  }
  if (flight.state === "failed" || flight.state === "cancelled") {
    return { ...seen, state: "failed", detail: flight.error?.trim() || flight.summary?.trim() || `The task was ${flight.state}.` };
  }
  return { ...seen, state: "running", detail: flight.summary?.trim() || flight.state };
}

function summarize(participants: readonly PlayParticipantRun[]): { outcome: PlayStatus["outcome"]; summary: string } {
  const answered = participants.filter((participant) => participant.state === "completed").length;
  const missing = participants.filter((participant) => participant.state !== "running" && participant.state !== "completed");
  const running = participants.filter((participant) => participant.state === "running");
  const count = `${answered} of ${participants.length} answers`;
  const gaps = missing.map((participant) => `${participant.label} ${participant.state === "not_sent" ? "was not sent" : participant.state === "unconfirmed" ? "dispatch unconfirmed" : "failed"}`).join(", ");
  if (running.length > 0) {
    return { outcome: "running", summary: [count, gaps, `waiting for ${running.map((participant) => participant.label).join(", ")}`].filter(Boolean).join("; ") };
  }
  return missing.length === 0 && answered > 0
    ? { outcome: "complete", summary: count }
    : { outcome: "incomplete", summary: [count, gaps].filter(Boolean).join("; ") };
}

async function changedInputs(inputs: readonly FrozenInput[]): Promise<string[]> {
  const checked = await Promise.all(inputs.map(async (input) => {
    if (!input.file) return null;
    const bytes = await readFile(input.file.path).catch(() => null);
    return bytes && sha256Hex(bytes) === input.file.sha256 ? null : input.name;
  }));
  return checked.filter((name): name is string => name !== null);
}

/**
 * Reads a run back and, once every participant has ended, settles its Work
 * record. A run with one missing answer waits for the requester. It is never
 * marked done.
 */
export async function readPlayStatus(
  workId: string,
  runtime: PlayRuntime,
  options: { actorId: string; onWarning?: (message: string) => void },
): Promise<PlayStatus> {
  const record = await runtime.readWork(workId);
  const receipt = record ? receiptOf(record) : null;
  if (!record || !receipt) throw new PlayError(`${workId} is not a play run on this host.`);
  const recorded = runOf(record);
  const participants = await Promise.all(receipt.participants.map((expected) => {
    const { label } = expected;
    const run = recorded.find((candidate) => candidate.label === label);
    return run ? readParticipant(run, runtime, expected) : Promise.resolve<PlayParticipantRun>({
      label, state: "unconfirmed", detail: `Scout has no task id for it. Run the play again with --request-id ${receipt.requestId}; it does not send twice.`,
    });
  }));
  const { outcome, summary } = summarize(participants);
  const status: PlayStatus = {
    schema: "scout.play-status/v1",
    workId,
    name: receipt.name,
    outcome,
    summary,
    briefSha256: receipt.briefSha256,
    participants,
    changedInputs: await changedInputs(receipt.inputs),
  };
  await settle(record, status, runtime, options).catch((error: unknown) => {
    options.onWarning?.(`Scout could not update ${workId}: ${error instanceof Error ? error.message : String(error)}`);
  });
  return status;
}

async function settle(record: WorkItemRecord, status: PlayStatus, runtime: PlayRuntime, options: { actorId: string }): Promise<void> {
  if (status.participants.some((participant) => participant.state === "unconfirmed")) return;
  if (status.outcome === "running" || record.state === "done" || record.state === "cancelled") return;
  const requester = record.requestedById ?? record.createdById;
  const waitingLabel = `Play is incomplete: ${status.summary}`;
  if (status.outcome === "incomplete" && record.state === "waiting" && record.waitingOn?.label === waitingLabel) return;
  await runtime.updateWork({
    workId: record.id,
    actorId: options.actorId,
    source: "scout-play",
    eventSummary: status.summary,
    metadata: { [PLAY_RUN_METADATA]: { outcome: status.outcome, participants: status.participants.map(({ answer: _answer, ...run }) => run) } },
    ...(status.outcome === "complete" ? { state: "done" as const } : {
      state: "waiting" as const,
      waitingOn: { kind: "actor" as const, label: waitingLabel, targetId: requester },
      nextMoveOwnerId: requester,
    }),
  });
}
