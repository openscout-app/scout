import { required } from "../errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { resolveDefaultSandboxWorkerUrl, runSandboxedFunction } from "@openscout/runtime/task-callback-sandbox";
import { runExtensionsCommand } from "../commands/extensions.ts";
import { createScoutCommandContext } from "../context.ts";
import {
  extractScoutExtensionArchiveBytes,
  extractScoutExtensionArchiveFile,
  fetchOfficialReleaseExtensionArchive,
  OFFICIAL_SCOUT_CHECKSUMS_ASSET,
  sha256Hex,
} from "./extension-archive.ts";
import { mutateScoutExtension, readScoutExtensionInstallReceipt } from "./extension-install.ts";
import { findScoutExtension } from "./extensions.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

type TarEntrySpec = {
  name: string;
  content?: string | Buffer;
  mode?: number;
  typeflag?: string;
  linkname?: string;
  paxRecords?: Record<string, string>;
};

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  target.write(encoded, offset, length - 1, "ascii");
  target[offset + length - 1] = 0;
}

function makeTarHeader(input: {
  name: string;
  size: number;
  mode: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(input.name, 0, Math.min(100, Buffer.byteLength(input.name)), "utf8");
  writeOctal(header, 100, 8, input.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, input.size);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = input.typeflag.charCodeAt(0);
  if (input.linkname) {
    header.write(input.linkname, 157, Math.min(100, Buffer.byteLength(input.linkname)), "utf8");
  }
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += required(header[i], "header");
  const checksum = sum.toString(8).padStart(6, "0");
  header.write(checksum, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function encodePax(records: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(records)) {
    const body = ` ${key}=${value}\n`;
    let len = Buffer.byteLength(body) + 1;
    while (true) {
      const candidate = `${len}${body}`;
      const actual = Buffer.byteLength(candidate);
      if (actual === len) {
        parts.push(Buffer.from(candidate, "utf8"));
        break;
      }
      len = actual;
    }
  }
  return Buffer.concat(parts);
}

function padTarBlock(data: Buffer): Buffer {
  const rem = data.length % 512;
  if (rem === 0) return data;
  return Buffer.concat([data, Buffer.alloc(512 - rem, 0)]);
}

function buildTarGz(entries: TarEntrySpec[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    if (entry.paxRecords) {
      const paxPayload = encodePax(entry.paxRecords);
      chunks.push(makeTarHeader({ name: "PaxHeader/entry", size: paxPayload.length, mode: 0o644, typeflag: "x" }));
      chunks.push(padTarBlock(paxPayload));
    }
    const typeflag = entry.typeflag ?? "0";
    const payload = typeflag === "5" || typeflag === "2" || typeflag === "1" || typeflag === "6"
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? "", "utf8");
    const mode = entry.mode ?? (typeflag === "5" ? 0o755 : 0o644);
    chunks.push(makeTarHeader({
      name: entry.name,
      size: payload.length,
      mode,
      typeflag,
      linkname: entry.linkname,
    }));
    if (payload.length > 0) {
      chunks.push(padTarBlock(payload));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function buildVercelBoardArchive(version = "0.1.0", wrapped = true): Buffer {
  const prefix = wrapped ? `scout-ext-vercel-board-${version}/` : "./";
  return buildTarGz([
    ...(wrapped ? [{ name: prefix, typeflag: "5", mode: 0o755 }] : []),
    {
      name: `${prefix}extension.json`,
      content: JSON.stringify({
        api: 1,
        version,
        summary: "Vercel Board MCP App server and hosted team board worker",
        command: "bin/vercel-board",
        mcp: { args: ["mcp"] },
      }, null, 2) + "\n",
    },
    { name: `${prefix}bin/`, typeflag: "5", mode: 0o755 },
    {
      name: `${prefix}bin/vercel-board`,
      mode: 0o755,
      content: "#!/bin/sh\necho vercel-board\n",
    },
    {
      name: `${prefix}board-view.html`,
      content: "<!doctype html><html><body>board</body></html>\n",
    },
    {
      name: `${prefix}vercel-board-worker.mjs`,
      content: "export const ok = true;\n",
    },
  ]);
}

function buildCallbackSandboxFixtureArchive(version = "0.10.1"): Buffer {
  return buildTarGz([
    {
      name: "./extension.json",
      paxRecords: { mtime: "1760000000.123456", "LIBARCHIVE.xattr.com.apple.provenance": "test" },
      content: JSON.stringify({
        api: 1,
        version,
        summary: "QuickJS WASM callback sandbox worker for task callbacks and routines",
        command: "bin/callback-sandbox",
      }, null, 2) + "\n",
    },
    {
      name: "./bin/callback-sandbox",
      mode: 0o755,
      content: "#!/bin/sh\necho callback-sandbox\n",
    },
    {
      name: "./task-callback-sandbox-worker-entry.js",
      content: "// fixture worker\n",
    },
  ]);
}

function runSubprocess(command: string, args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", rejectPromise);
    child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

describe("scout extension archive & release install", () => {
  test("installs and updates from local .tgz / .tar.gz archives with optional SHA-256 verification", async () => {
    const root = makeTempRoot("ext-archive-local-");
    const home = join(root, "extensions");
    const env = { OPENSCOUT_EXTENSIONS_HOME: home };

    const v1Archive = buildVercelBoardArchive("0.1.0", true);
    const v1Path = join(root, "scout-ext-vercel-board-0.1.0.tgz");
    writeFileSync(v1Path, v1Archive);
    const v1Sha = sha256Hex(v1Archive);

    const out: string[] = [];
    const ctx = createScoutCommandContext({ env, outputMode: "json", stdout: (line) => out.push(line) });
    await runExtensionsCommand(ctx, ["install", "vercel-board", v1Path, "--sha256", v1Sha]);

    const installed = JSON.parse(out.join("\n"));
    expect(installed).toMatchObject({
      action: "install",
      name: "vercel-board",
      status: "installed",
      version: "0.1.0",
    });
    expect(installed.treeDigest).toMatch(/^sha256:scout-extension-tree-v1:[a-f0-9]{64}$/);
    expect(readScoutExtensionInstallReceipt("vercel-board", env)).toEqual(installed);
    const ext = required(findScoutExtension("vercel-board", env), "findScoutExtension");
    expect(ext.refused).toBeUndefined();
    expect(ext.mcp).toEqual({ args: ["mcp"] });

    // Update from a second .tar.gz archive with conditional flags.
    const v2Archive = buildVercelBoardArchive("0.2.0", true);
    const v2Path = join(root, "scout-ext-vercel-board-0.2.0.tar.gz");
    writeFileSync(v2Path, v2Archive);
    const out2: string[] = [];
    const ctx2 = createScoutCommandContext({ env, outputMode: "json", stdout: (line) => out2.push(line) });
    await runExtensionsCommand(ctx2, [
      "update",
      "vercel-board",
      v2Path,
      "--sha256",
      sha256Hex(v2Archive),
      "--expect-generation",
      installed.publishedGeneration,
      "--expect-tree-digest",
      installed.treeDigest,
      "--operation-id",
      "tgz-update:1",
    ]);
    const updated = JSON.parse(out2.join("\n"));
    expect(updated).toMatchObject({
      action: "update",
      status: "installed",
      version: "0.2.0",
      previousArtifact: installed.publishedGeneration,
      operationId: "tgz-update:1",
    });
    expect(readScoutExtensionInstallReceipt("vercel-board", env)).toEqual(updated);
  });

  test("installs flat archive with PAX metadata and refuses SHA-256 mismatch before mutating home", async () => {
    const root = makeTempRoot("ext-archive-sha-");
    const home = join(root, "extensions");
    const env = { OPENSCOUT_EXTENSIONS_HOME: home };

    const archive = buildCallbackSandboxFixtureArchive("0.10.1");
    const archivePath = join(root, "scout-ext-callback-sandbox-0.10.1.tar.gz");
    writeFileSync(archivePath, archive);

    const ctx = createScoutCommandContext({ env, stdout: () => {} });
    await expect(
      runExtensionsCommand(ctx, ["install", "callback-sandbox", archivePath, "--sha256", "0".repeat(64)]),
    ).rejects.toThrow("SHA-256 mismatch");
    expect(existsSync(home)).toBe(false);

    // Matching digest succeeds and resolveDefaultSandboxWorkerUrl resolves it.
    await runExtensionsCommand(ctx, ["install", "callback-sandbox", archivePath, "--sha256", sha256Hex(archive)]);
    const workerUrl = resolveDefaultSandboxWorkerUrl(env);
    expect(fileURLToPath(workerUrl)).toBe(join(home, "callback-sandbox", "task-callback-sandbox-worker-entry.js"));
  });

  test("refuses path traversal, absolute paths, backslashes, symlinks, hardlinks, FIFOs and >32 MiB archives", () => {
    const badArchives: Array<[string, Buffer, string]> = [
      [
        "dotdot traversal",
        buildTarGz([
          { name: "../escape.txt", content: "pwned" },
        ]),
        "path traversal",
      ],
      [
        "nested dotdot traversal",
        buildTarGz([
          { name: "pkg/../../escape.txt", content: "pwned" },
        ]),
        "path traversal",
      ],
      [
        "absolute path",
        buildTarGz([
          { name: "/etc/passwd", content: "root:x:0:0" },
        ]),
        "absolute path",
      ],
      [
        "backslash path",
        buildTarGz([
          { name: "bin\\escape", content: "nope" },
        ]),
        "backslash",
      ],
      [
        "symbolic link",
        buildTarGz([
          { name: "extension.json", content: JSON.stringify({ api: 1, version: "1.0.0", command: "bin/run" }) },
          { name: "bin/run", typeflag: "2", linkname: "/bin/sh" },
        ]),
        "symbolic link",
      ],
      [
        "hard link",
        buildTarGz([
          { name: "extension.json", content: JSON.stringify({ api: 1, version: "1.0.0", command: "bin/run" }) },
          { name: "bin/run", typeflag: "1", linkname: "/bin/sh" },
        ]),
        "hard link",
      ],
      [
        "FIFO special file",
        buildTarGz([
          { name: "pipe", typeflag: "6" },
        ]),
        "special device or FIFO",
      ],
      [
        "missing extension.json",
        buildTarGz([
          { name: "bin/run", mode: 0o755, content: "#!/bin/sh\nexit 0\n" },
        ]),
        "extension.json",
      ],
    ];

    for (const [label, bytes, expectedMessage] of badArchives) {
      expect(() => extractScoutExtensionArchiveBytes(bytes), label).toThrow(expectedMessage);
    }

    // Gzip bomb (>34 MiB decompressed tar stream from small compressed payload).
    const hugeZeros = Buffer.alloc(36 * 1024 * 1024, 0);
    const bomb = gzipSync(hugeZeros);
    expect(bomb.byteLength).toBeLessThan(100 * 1024);
    expect(() => extractScoutExtensionArchiveBytes(bomb)).toThrow("32 MiB");

    // Local archive file path with missing file fails cleanly.
    const root = makeTempRoot("ext-archive-missing-");
    expect(() => extractScoutExtensionArchiveFile(join(root, "does-not-exist.tgz"))).toThrow();
  });

  test("fetches official release via mocked --from-release, verifies scout-ext-sha256sums.txt, and records full tree-digest receipt", async () => {
    const root = makeTempRoot("ext-release-mock-");
    const home = join(root, "extensions");
    const env = { OPENSCOUT_EXTENSIONS_HOME: home };

    const vbArchive = buildVercelBoardArchive("0.1.0", true);
    const vbSha = sha256Hex(vbArchive);
    const cbArchive = buildCallbackSandboxFixtureArchive("0.10.1");
    const cbSha = sha256Hex(cbArchive);
    const checksumsText = [
      `${vbSha}  scout-ext-vercel-board-0.1.0.tar.gz`,
      `${cbSha}  scout-ext-callback-sandbox-0.10.1.tar.gz`,
      "",
    ].join("\n");

    const requestedUrls: string[] = [];
    const mockFetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);

      if (url === "https://github.com/openscout-app/scout/releases/download/v0.10.1/scout-ext-sha256sums.txt") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://release-assets.githubusercontent.com/github-production-release-asset/1/sums.txt" },
        });
      }
      if (url === "https://release-assets.githubusercontent.com/github-production-release-asset/1/sums.txt") {
        return new Response(checksumsText, { status: 200 });
      }
      if (url === "https://github.com/openscout-app/scout/releases/download/v0.10.1/scout-ext-vercel-board-0.1.0.tar.gz") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/github-production-release-asset/2/vb.tar.gz" },
        });
      }
      if (url === "https://objects.githubusercontent.com/github-production-release-asset/2/vb.tar.gz") {
        return new Response(new Uint8Array(vbArchive), { status: 200 });
      }

      // Also support --from-release latest redirecting to v0.10.1.
      if (url === "https://github.com/openscout-app/scout/releases/latest/download/scout-ext-sha256sums.txt") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://github.com/openscout-app/scout/releases/download/v0.10.1/scout-ext-sha256sums.txt" },
        });
      }
      if (url === "https://github.com/openscout-app/scout/releases/download/v0.10.1/scout-ext-callback-sandbox-0.10.1.tar.gz") {
        return new Response(new Uint8Array(cbArchive), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    // 1. Pinned release tag for vercel-board.
    const out1: string[] = [];
    const ctx1 = createScoutCommandContext({ env, outputMode: "json", stdout: (line) => out1.push(line) });
    await runExtensionsCommand(ctx1, ["install", "vercel-board", "--from-release", "v0.10.1"], { fetchImpl: mockFetch });
    const vbReceipt = JSON.parse(out1.join("\n"));
    expect(vbReceipt).toMatchObject({
      action: "install",
      name: "vercel-board",
      status: "installed",
      version: "0.1.0",
    });
    expect(vbReceipt.treeDigest).toMatch(/^sha256:scout-extension-tree-v1:[a-f0-9]{64}$/);
    expect(readScoutExtensionInstallReceipt("vercel-board", env)).toEqual(vbReceipt);

    // 2. Default latest release with conditional install for callback-sandbox.
    const out2: string[] = [];
    const ctx2 = createScoutCommandContext({ env, outputMode: "json", stdout: (line) => out2.push(line) });
    await runExtensionsCommand(
      ctx2,
      ["install", "callback-sandbox", "--from-release", "--expect-absent", "--operation-id", "release-latest-1"],
      { fetchImpl: mockFetch },
    );
    const cbReceipt = JSON.parse(out2.join("\n"));
    expect(cbReceipt).toMatchObject({
      action: "install",
      name: "callback-sandbox",
      status: "installed",
      version: "0.10.1",
      operationId: "release-latest-1",
    });
    expect(readScoutExtensionInstallReceipt("callback-sandbox", env)).toEqual(cbReceipt);
    expect(requestedUrls).toContain(
      "https://github.com/openscout-app/scout/releases/latest/download/scout-ext-sha256sums.txt",
    );
    expect(requestedUrls).toContain(
      "https://github.com/openscout-app/scout/releases/download/v0.10.1/scout-ext-callback-sandbox-0.10.1.tar.gz",
    );
  });

  test("refuses mismatched release digest, non-official names, non-allowlisted repo/origin, and off-GitHub redirects", async () => {
    const vbArchive = buildVercelBoardArchive("0.1.0", true);
    const wrongDigest = "f".repeat(64);
    let calls = 0;

    // 1. Mismatched SHA-256 in scout-ext-sha256sums.txt refuses BEFORE extraction.
    const badDigestFetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(OFFICIAL_SCOUT_CHECKSUMS_ASSET)) {
        return new Response(`${wrongDigest}  scout-ext-vercel-board-0.1.0.tar.gz\n`, { status: 200 });
      }
      return new Response(new Uint8Array(vbArchive), { status: 200 });
    };

    await expect(
      fetchOfficialReleaseExtensionArchive("vercel-board", { tag: "v0.10.1", fetchImpl: badDigestFetch }),
    ).rejects.toThrow("SHA-256 mismatch");

    // 2. Non-allowlisted repo / origin / extension name refuse with ZERO network calls.
    const countingFetch = async () => {
      calls += 1;
      return new Response("should not be called", { status: 500 });
    };

    await expect(
      fetchOfficialReleaseExtensionArchive("not-official", { fetchImpl: countingFetch }),
    ).rejects.toThrow("official OpenScout release catalog");
    await expect(
      fetchOfficialReleaseExtensionArchive("vercel-board", { repo: "evil-org/scout", fetchImpl: countingFetch }),
    ).rejects.toThrow("non-allowlisted release repository");
    await expect(
      fetchOfficialReleaseExtensionArchive("vercel-board", { origin: "http://github.com", fetchImpl: countingFetch }),
    ).rejects.toThrow("non-allowlisted release origin");
    await expect(
      fetchOfficialReleaseExtensionArchive("vercel-board", { origin: "https://evil.example", fetchImpl: countingFetch }),
    ).rejects.toThrow("non-allowlisted release origin");
    expect(calls).toBe(0);

    // 3. Redirect to non-GitHub host, HTTP downgrade, or different GitHub repo is refused.
    for (const badLocation of [
      "https://evil.example/scout-ext-vercel-board-0.1.0.tar.gz",
      "http://objects.githubusercontent.com/scout-ext-vercel-board-0.1.0.tar.gz",
      "https://github.com/other-org/other-repo/releases/download/v0.10.1/scout-ext-sha256sums.txt",
    ]) {
      const redirectFetch = async () => new Response(null, { status: 302, headers: { location: badLocation } });
      await expect(
        fetchOfficialReleaseExtensionArchive("vercel-board", { tag: "v0.10.1", fetchImpl: redirectFetch }),
      ).rejects.toThrow("refused");
    }
  });

  test("rejects invalid archive/release CLI flag combinations without side effects", async () => {
    const root = makeTempRoot("ext-archive-flags-");
    const home = join(root, "extensions");
    const env = { OPENSCOUT_EXTENSIONS_HOME: home };
    const ctx = createScoutCommandContext({ env, stdout: () => {} });

    await expect(
      runExtensionsCommand(ctx, ["install", "vercel-board", root, "--sha256", "a".repeat(64)]),
    ).rejects.toThrow("--sha256 is only supported");
    await expect(
      runExtensionsCommand(ctx, ["install", "vercel-board", root, "--from-release"]),
    ).rejects.toThrow("cannot combine a local source path with --from-release");
    await expect(
      runExtensionsCommand(ctx, ["install", "vercel-board", "--from-release", "latest", "--from-release"]),
    ).rejects.toThrow("--from-release must not be repeated");
    await expect(
      runExtensionsCommand(ctx, ["install", "vercel-board", "--from-release", "latest", "--sha256", "not-hex"]),
    ).rejects.toThrow("64-character");
    await expect(
      runExtensionsCommand(ctx, ["install", "vercel-board", "--from-release", "../../evil"]),
    ).rejects.toThrow("invalid release tag");
    expect(existsSync(home)).toBe(false);

    const helpLines: string[] = [];
    const helpCtx = createScoutCommandContext({ env, stdout: (line) => helpLines.push(line) });
    await runExtensionsCommand(helpCtx, ["--help"]);
    const helpText = helpLines.join("\n");
    expect(helpText).toContain("--from-release");
    expect(helpText).toContain("--sha256");
  });

  test("builds callback-sandbox extension, installs via mutateScoutExtension, executes QuickJS worker, and removes cleanly", async () => {
    const repoRoot = resolve(import.meta.dir, "../../../../..");
    const runtimeDir = join(repoRoot, "packages/runtime");
    const built = await runSubprocess(
      process.execPath,
      [join(runtimeDir, "scripts/build-callback-sandbox-extension.mjs")],
      runtimeDir,
    );
    expect(built.code).toBe(0);

    const distExtDir = join(runtimeDir, "dist/callback-sandbox-extension");
    expect(existsSync(join(distExtDir, "extension.json"))).toBe(true);
    expect(existsSync(join(distExtDir, "bin/callback-sandbox"))).toBe(true);
    expect(existsSync(join(distExtDir, "task-callback-sandbox-worker-entry.js"))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(distExtDir, "extension.json"), "utf8"));
    expect(manifest).toMatchObject({
      api: 1,
      summary: "QuickJS WASM callback sandbox worker for task callbacks and routines",
      command: "bin/callback-sandbox",
    });

    const root = makeTempRoot("cb-sandbox-roundtrip-");
    const home = join(root, "extensions");
    const env = { OPENSCOUT_EXTENSIONS_HOME: home };

    const installed = mutateScoutExtension("install", "callback-sandbox", distExtDir, env);
    expect(installed.status).toBe("installed");
    expect(installed.treeDigest).toMatch(/^sha256:scout-extension-tree-v1:[a-f0-9]{64}$/);
    expect(readScoutExtensionInstallReceipt("callback-sandbox", env)).toEqual(installed);

    const found = findScoutExtension("callback-sandbox", env);
    expect(found).toBeDefined();
    expect(found?.refused).toBeUndefined();

    // Verify bin/callback-sandbox --help and worker subcommands.
    const helpRun = await runSubprocess(required(found, "found").command, ["--help"], root);
    expect(helpRun.code).toBe(0);
    expect(helpRun.stdout).toContain("scout callback-sandbox");
    const workerCmd = await runSubprocess(required(found, "found").command, ["worker"], root);
    expect(workerCmd.code).toBe(0);
    expect(realpathSync(workerCmd.stdout.trim())).toBe(
      realpathSync(join(home, "callback-sandbox", "task-callback-sandbox-worker-entry.js")),
    );

    // Verify resolveDefaultSandboxWorkerUrl resolves the installed extension worker and executes QuickJS.
    const workerUrl = resolveDefaultSandboxWorkerUrl(env);
    expect(fileURLToPath(workerUrl)).toBe(join(home, "callback-sandbox", "task-callback-sandbox-worker-entry.js"));

    const sandboxRun = await runSandboxedFunction({
      code: `export default async ({ value, scout }) => { const doubled = await scout.double(value); console.log("ok", doubled); return { doubled }; };`,
      data: { value: 21 },
      scout: { double: async (n: unknown) => Number(n) * 2 },
      captureReturnValue: true,
      workerUrl,
    });
    expect(sandboxRun).toEqual({
      ok: true,
      logs: ["ok 42"],
      value: { doubled: 42 },
    });

    // Remove round-trip leaves a disabled tombstone and stops resolving the extension worker.
    const removed = mutateScoutExtension("remove", "callback-sandbox", undefined, env);
    expect(removed.status).toBe("removed");
    expect(findScoutExtension("callback-sandbox", env)).toMatchObject({ removed: true });
    expect(readScoutExtensionInstallReceipt("callback-sandbox", env)).toEqual(removed);
    expect(fileURLToPath(resolveDefaultSandboxWorkerUrl(env))).not.toBe(
      join(home, "callback-sandbox", "task-callback-sandbox-worker-entry.js"),
    );
  }, 30_000);
});
