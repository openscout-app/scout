import { mkdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";

/**
 * Enrollment is an HTTP request to the listener itself, not a state-file
 * write by the CLI. Hold the first connection until the child owns the port.
 * Subsequent clients go straight to the child. Never replay a request.
 */
export function activateRoomListening(options: {
  controlHome: string;
  port: number;
  start: () => void;
  warn: (message: string) => void;
}) {
  const home = join(options.controlHome, "chat-listening");
  const host = "127.0.0.1";
  let watcher: FSWatcher | undefined;
  let started = false;
  const pending = new Set<Socket>();
  const gate = createServer({ pauseOnConnect: true }, socket => {
    socket.on("error", () => socket.destroy());
    socket.once("close", () => pending.delete(socket));
    socket.setTimeout(10_000, () => socket.destroy());
    pending.add(socket);
    wake();
  });
  function wake() {
    if (started) return;
    started = true;
    watcher?.close();
    gate.close();
    options.start();
  }
  function check() {
    if (started) return;
    try {
      const state = JSON.parse(readFileSync(join(home, "state.json"), "utf8"));
      if (state.subscriptions.some((s: { enabled: boolean }) => s.enabled)) wake();
    } catch (error) {
      // Let the owner diagnose malformed/unreadable stores.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") wake();
    }
  }
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    watcher = watch(home, { persistent: false }, (_, name) => {
      if (!name || name === "state.json") check();
    });
    watcher.on("error", wake);
    check();
    if (!started) {
      gate.on("error", () => {
        options.warn("room listening activation socket unavailable; falling back to normal supervision");
        wake();
      });
      gate.listen(options.port, host);
    }
  } catch { wake(); }
  return {
    ready() {
      for (const socket of pending) {
        if (socket.destroyed) continue;
        socket.setTimeout(0);
        const upstream = createConnection(options.port, host);
        upstream.on("error", () => socket.destroy());
        upstream.once("close", () => socket.destroy());
        socket.once("close", () => upstream.destroy());
        socket.pipe(upstream).pipe(socket);
      }
      pending.clear();
    },
    stop() {
      started = true;
      watcher?.close();
      gate.close();
      for (const socket of pending) socket.destroy();
      pending.clear();
    },
  };
}
