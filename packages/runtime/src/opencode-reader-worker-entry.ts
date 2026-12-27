import { parentPort } from "node:worker_threads";
import { OpenCodeStoreReader, type StoreRequest } from "./tail/opencode-store.js";

const reader = new OpenCodeStoreReader();
parentPort!.on("message", ({ id, request }: { id: number; request: StoreRequest }) => {
  parentPort!.postMessage({ id, result: reader.read(request) });
});
parentPort!.on("close", () => reader.close());
