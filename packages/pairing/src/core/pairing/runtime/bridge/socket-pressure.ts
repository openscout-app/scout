// Leave room below the server's hard limit for already-running RPCs. Never
// retry a backpressured send: Bun has already queued that frame.
export const SOCKET_LIMIT = 4 * 1024 * 1024;

interface Socket<T> {
  send(data: T): unknown;
  getBufferedAmount?(): number;
  readonly bufferedAmount?: number;
  pause?(): void;
  resume?(): void;
}

export function socketPressure<T extends string | Uint8Array = string | Uint8Array>(socket: Socket<T>, limit = SOCKET_LIMIT) {
  const high = limit / 2;
  const low = high / 2;
  const amount = () => socket.getBufferedAmount?.() ?? socket.bufferedAmount ?? 0;
  const canPause = typeof socket.pause === "function" && typeof socket.resume === "function";
  let blocked: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function drain() {
    if (!blocked || (!closed && amount() > low)) return;
    if (timer) clearInterval(timer);
    timer = undefined;
    blocked = undefined;
    release?.();
    release = undefined;
    if (!closed && canPause) socket.resume?.();
  }

  return {
    get blocked() { return blocked; },
    send(data: T) {
      if (closed) return;
      socket.send(data);
      if (blocked || amount() < high) return;
      blocked = new Promise<void>((resolve) => { release = resolve; });
      if (canPause) socket.pause?.();
      // Client WebSockets have bufferedAmount but no server drain callback.
      if (!socket.getBufferedAmount) timer = setInterval(drain, 20);
    },
    drain,
    close() {
      closed = true;
      drain();
    },
  };
}
