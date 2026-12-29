/**
 * Boot pays for every module a tool file imports, and a session uses few of
 * them. Tool files import schemas and text; what a handler runs is a deferred
 * module, loaded by the first call that needs it or by `loadDeferredModules`.
 *
 * The bundler keeps every export of a dynamically imported module, so defer
 * the file that holds the function, or a short named list such as
 * `runtime-tools.ts`, and not a wide package entry point.
 */

const deferredModules = new Set<() => Promise<unknown>>();

/** An `import()` that waits until a call needs it. */
export function deferred<Module>(load: () => Promise<Module>): () => Promise<Module> {
  deferredModules.add(load);
  return load;
}

/**
 * Load what is still deferred. A server runs for days, and an update replaces
 * the package files under it: a module not loaded by then is gone. So stdio and
 * explicitly prewarmed shared servers load them all, and is then as complete as if
 * nothing had been deferred. A module that fails here fails again, with its
 * own error, in the call that needs it.
 */
export async function loadDeferredModules(): Promise<void> {
  for (const load of deferredModules) {
    await load().catch(() => {});
    // Let a waiting request run before the next module.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Load them shortly after a server starts, once its client has listed the tools. */
export function scheduleDeferredModules(delayMs = 500): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => void loadDeferredModules(), delayMs);
  timer.unref?.();
  return timer;
}

type Lazy<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;

/** A function of a deferred module. Calling it always returns a promise. */
export function lazyCall<Module, Name extends keyof Module>(load: () => Promise<Module>, name: Name): Lazy<Module[Name]> {
  deferred(load);
  return (async (...args: unknown[]) => {
    const module = await load();
    return (module[name] as (...args: unknown[]) => unknown)(...args);
  }) as Lazy<Module[Name]>;
}

/** `T` with every method returning a promise, as a client that loads on first use must. */
export type LazyClient<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown ? Lazy<T[K]> : T[K];
};

/**
 * A client built on its first method call. Every name reads as a method, so
 * `known` must list each plain property and each optional method the client
 * leaves out.
 */
export function lazyClient<T extends object>(load: () => Promise<T>, known: Partial<LazyClient<T>> = {}): LazyClient<T> {
  let client: Promise<T> | undefined;
  const open = () => client ??= load().catch((error) => {
    client = undefined;
    throw error;
  });
  const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return new Proxy(known, {
    get(target, key) {
      // `then` would make an awaited client look like a promise.
      if (typeof key !== "string" || key === "then" || key in target) return Reflect.get(target, key);
      let method = methods.get(key);
      if (!method) {
        method = async (...args) => {
          const loaded = await open() as Record<string, (...args: unknown[]) => unknown>;
          return loaded[key]!(...args);
        };
        methods.set(key, method);
      }
      return method;
    },
  }) as LazyClient<T>;
}
