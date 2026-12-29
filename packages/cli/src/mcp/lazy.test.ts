import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deferred, lazyCall, lazyClient, loadDeferredModules } from "./lazy.ts";

describe("loadDeferredModules", () => {
  test("loads every deferred module, past one that fails", async () => {
    const loaded: string[] = [];
    const load = (name: string) => async () => { loaded.push(name); return { run: () => name }; };
    deferred(load("first"));
    const broken = deferred(async () => { throw new Error("load failed"); });
    lazyCall(load("last"), "run");

    await loadDeferredModules();
    expect(loaded).toEqual(["first", "last"]);
    await expect(broken()).rejects.toThrow("load failed");
  });

  // An update replaces the package files under a running server, so a module
  // that only a call would load may be gone by the time the call comes.
  test("no tool file imports a module the server would not load by itself", () => {
    const files = ["scout-mcp.ts", "server-core.ts", "default-dependencies.ts", "helpers.ts", "code-mode.ts", "address-service.ts", "agent-directory.ts", "transport/shared-http.ts",
      ...["tools", "apps"].flatMap((folder) => readdirSync(join(import.meta.dir, folder)).map((name) => join(folder, name)))]
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    const loose = files.flatMap((name) => readFileSync(join(import.meta.dir, name), "utf8").split("\n")
      .filter((line) => /(?<![.\w])import\("/.test(line.replace(/typeof import\("|: import\("|\?: import\("/g, "")) && !/(deferred|lazyCall)\(\(\) => import\("/.test(line))
      .map((line) => `${name}: ${line.trim()}`));
    expect(loose).toEqual([]);
  });
});

describe("lazyCall", () => {
  test("loads on the first call, passes the arguments through and always returns a promise", async () => {
    let loads = 0;
    const add = lazyCall(async () => {
      loads += 1;
      return { add: (left: number, right: number) => left + right };
    }, "add");
    expect(loads).toBe(0);
    expect(await add(2, 3)).toBe(5);
    expect(loads).toBe(1);
  });

  test("rejects with the function's own error, and tries a failed load again", async () => {
    let attempts = 0;
    const call = lazyCall(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("load failed");
      return { run: () => { throw new Error("handler failed"); } };
    }, "run");
    await expect(call()).rejects.toThrow("load failed");
    await expect(call()).rejects.toThrow("handler failed");
  });
});

describe("lazyClient", () => {
  class Counter {
    count = 0;
    next(): number { return ++this.count; }
  }

  test("builds one client for concurrent first calls and keeps its state", async () => {
    let built = 0;
    const client = lazyClient(async () => {
      built += 1;
      return new Counter();
    });
    expect(built).toBe(0);
    expect(await Promise.all([client.next(), client.next()])).toEqual([1, 2]);
    expect(await client.next()).toBe(3);
    expect(built).toBe(1);
  });

  test("builds again after a failed load", async () => {
    let built = 0;
    const client = lazyClient(async () => {
      built += 1;
      if (built === 1) throw new Error("load failed");
      return new Counter();
    });
    await expect(client.next()).rejects.toThrow("load failed");
    expect(await client.next()).toBe(1);
  });

  test("answers known properties without loading, and is not a promise", async () => {
    const client = lazyClient<{ remoteHost?: string; read(): string }>(
      async () => { throw new Error("must not load"); },
      { remoteHost: undefined },
    );
    expect(client.remoteHost).toBeUndefined();
    expect(await Promise.resolve(client)).toBe(client);
  });
});
