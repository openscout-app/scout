import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { OpenCodeStoreFingerprint, OpenCodeStoreSession, OpenCodeStoreTurns, StoreRequest } from "./opencode-store.js";

function workerUrl(): URL {
  const name = "opencode-reader-worker-entry";
  if (import.meta.url.endsWith(".ts")) return new URL(`../${name}.ts`, import.meta.url);
  const paths = ["./", "../", "./runtime/"].map(dir => new URL(`${dir}${name}.js`, import.meta.url));
  return paths.find(url => existsSync(url)) ?? paths[0]!;
}

// One serial reader for the shared DB. A failed read is unavailable, never
// an empty page that might retire existing watchers. Bound queued work too.
let worker: Worker | undefined;
let next = 0;
const pending = new Map<number, (result: unknown) => void>();
function start(): Worker {
  const current = new Worker(workerUrl());
  const failed = () => {
    if (current !== worker) return;
    worker = undefined;
    for (const complete of pending.values()) complete(null);
    pending.clear();
  };
  current.on("error", failed);
  current.on("exit", failed);
  current.on("message", ({ id, result }) => {
    pending.get(id)?.(result);
    if (!pending.size) current.unref();
  });
  return current;
}

export function queryStore(request: Extract<StoreRequest, { kind: "list" }>): Promise<OpenCodeStoreSession[] | null>;
export function queryStore(request: Extract<StoreRequest, { kind: "state" }>): Promise<OpenCodeStoreFingerprint | null>;
export function queryStore(request: Extract<StoreRequest, { kind: "turns" }>): Promise<OpenCodeStoreTurns | null>;
export function queryStore(request: StoreRequest): Promise<unknown> {
  if (pending.size >= 128) return Promise.resolve(null);
  return new Promise(resolve => {
    const id = ++next;
    const timeout = setTimeout(() => {
      const stuck = worker;
      for (const complete of pending.values()) complete(null);
      worker = undefined;
      void stuck?.terminate();
    }, 15_000);
    pending.set(id, result => {
      clearTimeout(timeout);
      pending.delete(id);
      resolve(result);
    });
    try {
      worker ??= start();
      worker.ref();
      worker.postMessage({ id, request });
    } catch {
      pending.get(id)?.(null);
      if (!pending.size) worker?.unref();
    }
  });
}
