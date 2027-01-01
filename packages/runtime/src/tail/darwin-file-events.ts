import { createRequire } from "node:module";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Pointer } from "bun:ffi";

type Listener = { changed(): void; released(): void };

// Bun's directory events on Darwin can wait for a writer to close. A
// dispatch vnode source also observes writes on an open descriptor.
// See <dispatch/source.h>, <dispatch/object.h> and <dlfcn.h>.
function darwinWrites() {
  const { dlopen, ptr, JSCallback } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi");
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    dlsym: { args: ["i64", "ptr"], returns: "ptr" },
    dispatch_source_create: { args: ["ptr", "u64", "u64", "ptr"], returns: "ptr" },
    dispatch_set_context: { args: ["ptr", "ptr"], returns: "void" },
    dispatch_source_set_event_handler_f: { args: ["ptr", "ptr"], returns: "void" },
    dispatch_source_set_registration_handler_f: { args: ["ptr", "ptr"], returns: "void" },
    dispatch_source_set_cancel_handler_f: { args: ["ptr", "ptr"], returns: "void" },
    dispatch_activate: { args: ["ptr"], returns: "void" },
    dispatch_source_cancel: { args: ["ptr"], returns: "void" },
    dispatch_release: { args: ["ptr"], returns: "void" },
  });
  const RTLD_DEFAULT = -2n;
  const type = symbols.dlsym(RTLD_DEFAULT, ptr(Buffer.from("_dispatch_source_type_vnode\0")));
  if (!type) throw Error("Native file notifications unavailable");
  // Bun may return a pointer as either a tagged number or a bigint.
  // Normalize the registration and callback keys without losing bits.
  const listeners = new Map<bigint, Listener>();
  const event = new JSCallback((source: Pointer | bigint) => {
    listeners.get(BigInt(source))?.changed();
  }, { args: ["ptr"], returns: "void", threadsafe: true });
  const cancelled = new JSCallback((source: Pointer | bigint) => {
    const listener = listeners.get(BigInt(source));
    if (!listener) return;
    listeners.delete(BigInt(source));
    symbols.dispatch_release(source);
    listener.released();
  }, { args: ["ptr"], returns: "void", threadsafe: true });
  return (fd: number, changed: () => void, released: () => void) => {
    const WRITE = 0x02, EXTEND = 0x04, ATTRIB = 0x08, LINK = 0x10, RENAME = 0x20, DELETE = 0x01, REVOKE = 0x40;
    const source = symbols.dispatch_source_create(type, BigInt(fd), BigInt(WRITE | EXTEND | ATTRIB | LINK | RENAME | DELETE | REVOKE), null);
    if (!source) throw Error("Cannot watch file");
    let active = true;
    listeners.set(BigInt(source), { changed: () => { if (active) changed(); }, released });
    symbols.dispatch_set_context(source, source);
    symbols.dispatch_source_set_event_handler_f(source, event.ptr);
    // One initial notice closes the gap while dispatch registers the fd.
    symbols.dispatch_source_set_registration_handler_f(source, event.ptr);
    symbols.dispatch_source_set_cancel_handler_f(source, cancelled.ptr);
    symbols.dispatch_activate(source);
    return () => {
      if (!active) return;
      active = false;
      // Closing before the cancellation handler runs can recycle a watched fd.
      symbols.dispatch_source_cancel(source);
    };
  };
}

let register: ReturnType<typeof darwinWrites> | undefined;
const files = new Map<string, { observers: Set<() => void>; cancel(): void }>();

/** Complement parent directory notifications for an already selected file.
 * Request events only. Leave content reads to the caller and keep one source per inode
 * until the last subscriber leaves. Other platforms use their normal watch. */
export async function observeOpenWrites(path: string, notify: () => void): Promise<() => void> {
  if (process.platform !== "darwin" || !process.versions.bun) return () => {};
  register ??= darwinWrites();
  const O_EVTONLY = 0x8000; // Darwin <sys/fcntl.h>
  const fd = await open(path, O_EVTONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let owned = false;
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile()) throw Error("Unsupported file");
    const key = stat.dev + ":" + stat.ino;
    let group = files.get(key);
    if (!group) {
      const observers = new Set<() => void>();
      const cancel = register(fd.fd, () => {
        for (const changed of observers) changed();
      }, () => { void fd.close().catch(() => {}); });
      owned = true;
      group = { observers, cancel };
      files.set(key, group);
    }
    const { observers, cancel } = group;
    observers.add(notify);
    return () => {
      if (observers.delete(notify) && !observers.size) {
        files.delete(key);
        cancel();
      }
    };
  } finally {
    if (!owned) await fd.close();
  }
}
