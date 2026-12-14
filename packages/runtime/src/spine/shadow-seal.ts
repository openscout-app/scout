import { createHash } from "node:crypto";
import type { SpineCommand, SpineShadowWatermark } from "./types.js";
import type { SpineWriter } from "./writer.js";

export type SealedShadowWatermarkPayload = {
  readonly writer: SpineWriter;
  readonly commands: readonly SpineCommand[];
  readonly commandDigest: string;
  readonly watermark: Readonly<SpineShadowWatermark>;
  readonly expectedBaseSeq?: number;
  readonly expectedBaseWatermark?: number;
  readonly writeWatermark: boolean;
  readonly seedOnlyWhenAbsent: boolean;
};

export type SpineShadowCommitSeal = {
  readonly __brand: "SpineShadowCommitSeal";
};

const sealedCommits = new WeakMap<object, SealedShadowWatermarkPayload>();

function computeSealedCommandsDigest(commands: readonly SpineCommand[]): string {
  return createHash("sha256").update(JSON.stringify(commands), "utf8").digest("hex");
}

export function createShadowCommitSeal(payload: {
  writer: SpineWriter;
  commands: readonly SpineCommand[];
  watermark: Readonly<SpineShadowWatermark>;
  expectedBaseSeq?: number;
  expectedBaseWatermark?: number;
  writeWatermark?: boolean;
  seedOnlyWhenAbsent?: boolean;
}): SpineShadowCommitSeal {
  const token: SpineShadowCommitSeal = Object.freeze({ __brand: "SpineShadowCommitSeal" as const });
  sealedCommits.set(
    token,
    Object.freeze({
      writer: payload.writer,
      commands: payload.commands,
      commandDigest: computeSealedCommandsDigest(payload.commands),
      watermark: Object.freeze({ ...payload.watermark }),
      ...(payload.expectedBaseSeq !== undefined ? { expectedBaseSeq: payload.expectedBaseSeq } : {}),
      ...(payload.expectedBaseWatermark !== undefined ? { expectedBaseWatermark: payload.expectedBaseWatermark } : {}),
      writeWatermark: payload.writeWatermark !== false,
      seedOnlyWhenAbsent: payload.seedOnlyWhenAbsent === true,
    }),
  );
  return token;
}

export function verifyShadowCommitSeal(
  seal: unknown,
  writer: SpineWriter,
  commands: readonly SpineCommand[],
  watermark: Readonly<SpineShadowWatermark>,
): SealedShadowWatermarkPayload | null {
  if (!seal || typeof seal !== "object") return null;
  const payload = sealedCommits.get(seal);
  if (!payload) return null;
  if (payload.writer !== writer) return null;
  if (payload.commands !== commands) return null;
  if (
    payload.watermark.idemPrefix !== watermark.idemPrefix
    || payload.watermark.startEntryIndex !== watermark.startEntryIndex
    || payload.watermark.committedEndExclusive !== watermark.committedEndExclusive
  ) {
    return null;
  }
  if (computeSealedCommandsDigest(commands) !== payload.commandDigest) return null;
  return payload;
}
