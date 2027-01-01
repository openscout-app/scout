import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { createAdapter } from "./adapter.js";
import {
  clearAntigravityProbeCache,
  provisionManagedAntigravityExecutable,
  resolveAntigravityExecutable,
} from "./installation.js";
import {
  assertAntigravitySessionNotHeldByDesktopApp,
  checkAntigravityPresenceLock,
} from "./lock-guard.js";
import {
  antigravityCliTarget,
  parseAntigravityCliRelease,
} from "./release-manifest.js";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function unlockTree(target: string): Promise<void> {
  await chmod(target, 0o700).catch(() => undefined);
  const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await unlockTree(join(target, entry.name));
    } else {
      await chmod(join(target, entry.name), 0o600).catch(() => undefined);
    }
  }
}

afterEach(async () => {
  clearAntigravityProbeCache();
  for (const root of tempRoots.splice(0)) {
    await unlockTree(root);
    rmSync(root, { recursive: true, force: true });
  }
});

describe("antigravity-acp release-manifest & on-demand installation (AC-4, AC-5)", () => {
  test("validates official Google GCS release URLs and rejects untrusted hosts or malformed digests", () => {
    const sha512 = "a".repeat(128);
    expect(antigravityCliTarget("darwin", "arm64")).toBe("darwin_arm64");
    expect(antigravityCliTarget("darwin", "x64")).toBe("darwin_amd64");
    expect(antigravityCliTarget("linux", "x64", true)).toBe("linux_amd64_musl");
    expect(antigravityCliTarget("win32", "x64")).toBe("windows_amd64");

    const valid = parseAntigravityCliRelease(
      {
        version: "1.6.4",
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/darwin-arm/cli_mac_arm64.tar.gz",
        sha512,
      },
      "darwin",
      "arm64",
    );
    expect(valid).not.toBeNull();
    expect(valid?.format).toBe("tar.gz");
    expect(valid?.executable.name).toBe("antigravity");

    // Reject untrusted origin
    expect(
      parseAntigravityCliRelease(
        {
          version: "1.6.4",
          url: "https://evil.example.com/antigravity-public/antigravity-cli/1.6.4-123/darwin-arm/cli_mac_arm64.tar.gz",
          sha512,
        },
        "darwin",
        "arm64",
      ),
    ).toBeNull();

    // Reject wrong platform archive
    expect(
      parseAntigravityCliRelease(
        {
          version: "1.6.4",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-123/linux-x64/cli_linux_x64.tar.gz",
          sha512,
        },
        "darwin",
        "arm64",
      ),
    ).toBeNull();
  });

  test("provisions SHA-512-verified tar.gz on demand, locks 0555/0500, and rejects SHA-512 mismatches", async () => {
    const work = makeTempDir("scout-agy-install-");
    const srcDir = join(work, "src");
    mkdirSync(srcDir, { recursive: true });
    const fakeBinary = join(srcDir, "antigravity");
    writeFileSync(
      fakeBinary,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.6.4"
  exit 0
fi
if [ "$1" = "acp" ] && [ "$2" = "--help" ]; then
  echo "Usage: agy acp --stdio"
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );
    const archivePath = join(work, "cli_mac_arm64.tar.gz");
    await execFileAsync("tar", ["-czf", archivePath, "-C", srcDir, "antigravity"]);
    const archiveBytes = readFileSync(archivePath);
    const sha512 = createHash("sha512").update(archiveBytes).digest("hex");

    const manifestUrl =
      "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json";
    const downloadUrl =
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-123456/darwin-arm/cli_mac_arm64.tar.gz";

    // 1. Mismatched SHA-512 fails closed without installing
    const badBase = join(work, "bad-home");
    const badFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href === manifestUrl) {
        return new Response(
          JSON.stringify({ version: "1.6.4", url: downloadUrl, sha512: "f".repeat(128) }),
          { status: 200 },
        );
      }
      return new Response(archiveBytes, { status: 200 });
    }) as typeof globalThis.fetch;

    await expect(
      provisionManagedAntigravityExecutable({
        baseDir: badBase,
        platform: "darwin",
        arch: "arm64",
        fetchImpl: badFetch,
      }),
    ).rejects.toThrow("SHA-512 checksum verification");

    // 2. Valid SHA-512 installs, locks binary 0555 & version dir 0500, and reuses cached managed binary on next call
    const goodBase = join(work, "good-home");
    let downloadCalls = 0;
    const goodFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href === manifestUrl) {
        return new Response(
          JSON.stringify({ version: "1.6.4", url: downloadUrl, sha512 }),
          { status: 200 },
        );
      }
      downloadCalls += 1;
      return new Response(archiveBytes, { status: 200 });
    }) as typeof globalThis.fetch;

    const emptyHome = join(work, "empty-user-home");
    mkdirSync(emptyHome, { recursive: true });
    const resolved = await resolveAntigravityExecutable({
      env: { HOME: emptyHome, PATH: "" },
      baseDir: goodBase,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: goodFetch,
    });
    expect(resolved.source).toBe("managed");
    expect(resolved.version).toBe("1.6.4");
    expect(existsSync(resolved.executablePath)).toBe(true);
    expect(downloadCalls).toBe(1);

    const exeMode = statSync(resolved.executablePath).mode & 0o777;
    const dirMode = statSync(join(resolved.executablePath, "..")).mode & 0o777;
    expect(exeMode).toBe(0o555);
    expect(dirMode).toBe(0o500);

    // Second resolution hits the active.json managed install with zero network fetches
    const cached = await resolveAntigravityExecutable({
      env: { HOME: emptyHome, PATH: "" },
      baseDir: goodBase,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: (async () => {
        throw new Error("unexpected network fetch");
      }) as unknown as typeof globalThis.fetch,
    });
    expect(cached).toEqual(resolved);
  });

  test("enforces presence/<id>.lock single-writer guard and calm human -32603 / stdout sign-in errors", async () => {
    const home = makeTempDir("scout-agy-lock-");
    const sessionId = "2899582c-71ad-4b6e-8640-a7d046911479";
    const lockDir = join(home, ".gemini", "antigravity", "presence");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, `${sessionId}.lock`), "");

    const check = await checkAntigravityPresenceLock(sessionId, {
      home,
      execLsof: async () => `p4242\nclanguage_server_macos_arm\n`,
    });
    expect(check.heldByDesktopApp).toBe(true);
    expect(check.desktopPids).toEqual([4242]);

    await expect(
      assertAntigravitySessionNotHeldByDesktopApp(sessionId, {
        home,
        execLsof: async () => `p4242\nclanguage_server\n`,
      }),
    ).rejects.toThrow("This conversation is open in Antigravity App");

    // Verify -32603 'No browser is available here' maps to calm human sign-in copy
    const dir = makeTempDir("scout-agy-auth-");
    const fakeAgy = join(dir, "agy-no-browser");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [] } }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "No browser is available here to complete login" } }));
  }
}`,
      { mode: 0o700 },
    );

    const adapter = createAdapter({
      sessionId: "scout-auth-check",
      name: "Antigravity",
      cwd: dir,
      options: { command: fakeAgy, startupTimeoutMs: 3_000 },
    });
    try {
      await expect(adapter.start()).rejects.toThrow(
        "Antigravity is not signed in on this machine. Open Antigravity App or run 'agy acp --login' on that host, then retry.",
      );
    } finally {
      await adapter.shutdown();
    }
  });
});
