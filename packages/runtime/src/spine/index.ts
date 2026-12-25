import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { SpineBlobStore } from "./blobs.js";
import { createSpineHttpHandler, handleSpineNodeRequest, type SpineHttpDeps } from "./http.js";
import { SpineReaderPool } from "./reader.js";
import { SpineShadowMirror } from "./shadow.js";
import type { SpineOpenOptions } from "./types.js";
import { SpineWriter } from "./writer.js";

export * from "./types.js";
export * from "./path-safety.js";
export * from "./schema.js";
export * from "./blobs.js";
export * from "./writer.js";
export * from "./receipt-compaction.js";
export * from "./body-compaction.js";
export * from "./log-keys.js";
export * from "./request-ledger.js";
export * from "./reader.js";
export * from "./stream.js";
export * from "./peer-changes.js";
export * from "./peer-mirror.js";
export * from "./http.js";
export * from "./shadow.js";
export * from "./legacy-migrator.js";
export * from "./replay-cli.js";
export * from "./daemon-bridge.js";
export * from "./flight-machine.js";

export type SpineKernel = {
  writer: SpineWriter;
  reader: SpineReaderPool;
  blobs: SpineBlobStore;
  httpHandler: (request: Request) => Promise<Response>;
  handleNodeRequest: (req: RuntimeHttpRequestLike, res: RuntimeHttpResponseLike) => Promise<boolean>;
  createShadowMirror: (options?: { idemPrefix?: string }) => SpineShadowMirror;
  close: () => void;
};

export function openSpineKernel(
  options: SpineOpenOptions & {
    heartbeatMs?: number;
    maxPendingFrames?: number;
    maxCommandBytes?: number;
    drainTimeoutMs?: number;
    onStreamShed?: (reason: string) => void;
  },
): SpineKernel {
  const writer = new SpineWriter(options);
  let reader: SpineReaderPool;
  try {
    reader = new SpineReaderPool({
      dbPath: options.dbPath,
      blobs: writer.blobs,
      poolSize: options.readerPoolSize,
      inlineBodyLimitBytes: options.inlineBodyLimitBytes,
      sharedMemoryDb: options.dbPath === ":memory:" ? writer.db : undefined,
    });
  } catch (error) {
    writer.close();
    throw error;
  }

  const httpDeps: SpineHttpDeps = {
    writer,
    reader,
    subscribeHead: (listener) => writer.subscribeHead(listener),
    heartbeatMs: options.heartbeatMs,
    maxPendingFrames: options.maxPendingFrames,
    maxCommandBytes: options.maxCommandBytes,
    drainTimeoutMs: options.drainTimeoutMs,
    onStreamShed: options.onStreamShed,
  };

  const httpHandler = createSpineHttpHandler(httpDeps);

  return {
    writer,
    reader,
    blobs: writer.blobs,
    httpHandler,
    handleNodeRequest: (req, res) => handleSpineNodeRequest(httpDeps, req, res),
    createShadowMirror: (shadowOpts) => new SpineShadowMirror(writer, reader, shadowOpts),
    close: () => {
      reader.close();
      writer.close();
    },
  };
}
