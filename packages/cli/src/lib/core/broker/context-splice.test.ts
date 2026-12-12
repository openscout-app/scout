import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendContextSpliceToBody,
  buildCallerContextSplice,
  ContextSpliceError,
  isSecretPathBlocked,
} from "./context-splice.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = makeTempDir("scout-splice-repo-");
  const run = (args: string[]) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if ((res.status ?? 1) !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test User"]);
  writeFileSync(join(dir, "app.ts"), "export const answer = 41;\n", "utf8");
  writeFileSync(join(dir, ".env"), "API_KEY=initial-secret\n", "utf8");
  writeFileSync(join(dir, ".env.example"), "API_KEY=replace-me\n", "utf8");
  run(["add", "app.ts", ".env", ".env.example"]);
  run(["commit", "-m", "initial"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("buildCallerContextSplice", () => {
  test("reads repo-contained files with verified SHA-256 content seals and appends cleanly to body", () => {
    const repo = initTempGitRepo();
    const content = "export const answer = 42;\n";
    writeFileSync(join(repo, "app.ts"), content, "utf8");

    const splice = buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["app.ts", ".env.example"],
    });
    expect(splice).not.toBeNull();
    expect(splice!.summary.truncated).toBe(false);
    expect(splice!.summary.items).toHaveLength(2);

    const appItem = splice!.summary.items.find((item) => item.label === "app.ts")!;
    expect(appItem.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(appItem.bytes).toBe(Buffer.byteLength(content, "utf8"));

    const body = appendContextSpliceToBody("Please review app.ts.", splice);
    expect(body).toContain("Please review app.ts.");
    expect(body).toContain(`sha256=${splice!.summary.bundleSha256}`);
    expect(body).toContain("export const answer = 42;");
  });

  test("rejects traversal escapes, symlink escapes outside repo root, secret files, and binary files", () => {
    const repo = initTempGitRepo();
    const outsideDir = makeTempDir("scout-splice-outside-");
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "outside secret\n", "utf8");
    symlinkSync(outsideFile, join(repo, "escape-link.txt"));

    mkdirSync(join(repo, ".ssh"), { recursive: true });
    writeFileSync(join(repo, ".ssh", "id_rsa"), "PRIVATE KEY\n", "utf8");
    writeFileSync(join(repo, "server.pem"), "CERT\n", "utf8");
    symlinkSync(join(repo, ".env"), join(repo, "innocent-link.txt"));
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    expect(() => buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: [outsideFile],
    })).toThrow(ContextSpliceError);

    expect(() => buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["escape-link.txt"],
    })).toThrow(/outside repository\/workspace root/u);

    for (const secretPath of [".env", "innocent-link.txt", ".ssh/id_rsa", "server.pem"]) {
      expect(() => buildCallerContextSplice({
        currentDirectory: repo,
        attachFiles: [secretPath],
      })).toThrow(/secret or credential file/u);
    }

    expect(() => buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["bin.dat"],
    })).toThrow(/binary file/u);

    expect(isSecretPathBlocked(".env.local")).toBe(true);
    expect(isSecretPathBlocked("certs/private.key")).toBe(true);
    expect(isSecretPathBlocked("gcp-service-account.json")).toBe(true);
    expect(isSecretPathBlocked(".npmrc")).toBe(true);
    expect(isSecretPathBlocked(".env.example")).toBe(false);
  });

  test("attaches caller-side git diff while stripping secret paths and rejecting option injection", () => {
    const repo = initTempGitRepo();
    writeFileSync(join(repo, "app.ts"), "export const answer = 99;\n", "utf8");
    writeFileSync(join(repo, ".env"), "API_KEY=super-live-secret\n", "utf8");

    const splice = buildCallerContextSplice({
      currentDirectory: repo,
      attachDiff: true,
    });
    expect(splice).not.toBeNull();
    expect(splice!.items).toHaveLength(1);
    const diffItem = splice!.items[0]!;
    expect(diffItem.kind).toBe("diff");
    expect(diffItem.content).toContain("answer = 99");
    expect(diffItem.content).not.toContain("super-live-secret");
    expect(diffItem.content).not.toContain("API_KEY=");
    expect(diffItem.sha256).toBe(createHash("sha256").update(diffItem.content).digest("hex"));

    // Option injection via attachDiff rev range must be rejected.
    expect(() => buildCallerContextSplice({
      currentDirectory: repo,
      attachDiff: "--output=/tmp/pwn",
    })).toThrow(/Invalid git revision/u);
  });

  test("enforces per-file and total byte caps deterministically with valid UTF-8 and SHA-256", () => {
    const repo = initTempGitRepo();
    const bigText = "é".repeat(400); // 800 UTF-8 bytes
    writeFileSync(join(repo, "big.txt"), bigText, "utf8");

    const splice = buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["big.txt"],
      maxFileBytes: 101, // odd byte cap right inside a 2-byte UTF-8 char
      maxTotalBytes: 200,
    });
    expect(splice).not.toBeNull();
    const item = splice!.items[0]!;
    expect(item.truncated).toBe(true);
    expect(item.bytes).toBeLessThanOrEqual(101);
    expect(item.originalBytes).toBe(800);
    expect(item.content.includes("\uFFFD")).toBe(false);
    expect(item.sha256).toBe(createHash("sha256").update(item.content).digest("hex"));
  });
});
