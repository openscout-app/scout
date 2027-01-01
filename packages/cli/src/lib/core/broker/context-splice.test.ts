import { required } from "../../shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSystemFile } from "@openscout/runtime/setup";
import {
  appendContextSpliceToBody,
  buildCallerContextSplice,
  ContextSpliceError,
  isSecretPathBlocked,
  readContainedGitDiff,
  readContainedRegularFile,
  resolveCanonicalContainmentRoot,
} from "./context-splice.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execSystemFile("git", ["-C", cwd, "-c", "core.excludesFile=/dev/null", ...args], {
    // Fixtures deliberately track .env, even when the developer ignores it globally.
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    timeoutMs: 5_000,
    maxStdoutBytes: 64 * 1024,
  });
}

async function initTempGitRepo(): Promise<string> {
  const dir = makeTempDir("scout-splice-repo-");
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await runGit(dir, ["config", "user.name", "Test User"]);
  writeFileSync(join(dir, "app.ts"), "export const answer = 41;\n", "utf8");
  writeFileSync(join(dir, ".env"), "API_KEY=initial-secret\n", "utf8");
  writeFileSync(join(dir, ".env.example"), "API_KEY=replace-me\n", "utf8");
  mkdirSync(join(dir, ".ssh"), { recursive: true });
  writeFileSync(join(dir, ".ssh", ".env.example"), "SSH_INITIAL=1\n", "utf8");
  await runGit(dir, ["add", "app.ts", ".env", ".env.example", ".ssh/.env.example"]);
  await runGit(dir, ["commit", "-m", "initial"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(required(tempDirs.pop(), "tempDirs"), { recursive: true, force: true });
  }
});

describe("buildCallerContextSplice", () => {
  test("reads repo-contained files with verified SHA-256 content seals and appends cleanly to body", async () => {
    const repo = await initTempGitRepo();
    const content = "export const answer = 42;\n";
    writeFileSync(join(repo, "app.ts"), content, "utf8");

    const splice = await buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["app.ts", ".env.example"],
    });
    expect(splice).not.toBeNull();
    expect(required(splice, "splice").summary.truncated).toBe(false);
    expect(required(splice, "splice").summary.items).toHaveLength(2);

    const appItem = required(required(splice, "splice").summary.items.find((item) => item.label === "app.ts"), "splice");
    expect(appItem.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(appItem.bytes).toBe(Buffer.byteLength(content, "utf8"));

    const body = appendContextSpliceToBody("Please review app.ts.", splice);
    expect(body).toContain("Please review app.ts.");
    expect(body).toContain(`sha256=${required(splice, "splice").summary.bundleSha256}`);
    expect(body).toContain("export const answer = 42;");
  });

  test("rejects traversal escapes, symlinks, secret directories/files (including .ssh/.env.example), binary files, and invalid UTF-8", async () => {
    const repo = await initTempGitRepo();
    const outsideDir = makeTempDir("scout-splice-outside-");
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "outside secret\n", "utf8");
    symlinkSync(outsideFile, join(repo, "escape-link.txt"));

    writeFileSync(join(repo, ".ssh", "id_rsa"), "PRIVATE KEY\n", "utf8");
    writeFileSync(join(repo, "server.pem"), "CERT\n", "utf8");
    symlinkSync(join(repo, ".env"), join(repo, "innocent-link.txt"));
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(repo, "bad-utf8.txt"), Buffer.alloc(32 * 1024, 0xff));

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: [outsideFile],
    })).rejects.toThrow(ContextSpliceError);

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["escape-link.txt"],
    })).rejects.toThrow(/symbolic links are not permitted|outside repository\/workspace root/u);

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["innocent-link.txt"],
    })).rejects.toThrow(/symbolic links are not permitted|secret or credential file/u);

    for (const secretPath of [".env", ".ssh/.env.example", ".ssh/id_rsa", "server.pem"]) {
      await expect(buildCallerContextSplice({
        currentDirectory: repo,
        attachFiles: [secretPath],
      })).rejects.toThrow(/secret or credential file/u);
    }

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["bin.dat"],
    })).rejects.toThrow(/binary file/u);

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["bad-utf8.txt"],
    })).rejects.toThrow(/non-UTF-8 or binary file/u);

    expect(isSecretPathBlocked(".ssh/.env.example")).toBe(true);
    expect(isSecretPathBlocked(".openscout/secrets/note")).toBe(true);
    expect(isSecretPathBlocked(".env.local")).toBe(true);
    expect(isSecretPathBlocked("certs/private.key")).toBe(true);
    expect(isSecretPathBlocked("gcp-service-account.json")).toBe(true);
    expect(isSecretPathBlocked(".npmrc")).toBe(true);
    expect(isSecretPathBlocked(".env.example")).toBe(false);

    // Sensitive containment root (`.ssh` directory itself) and blank root must fail closed.
    const sshRootParent = makeTempDir("scout-splice-ssh-parent-");
    const sshRoot = join(sshRootParent, ".ssh");
    mkdirSync(sshRoot, { recursive: true });
    writeFileSync(join(sshRoot, "config"), "Host prod\n", "utf8");
    await expect(buildCallerContextSplice({
      currentDirectory: sshRoot,
      attachFiles: ["config"],
    })).rejects.toThrow(/secret or credential directory/u);
    await expect(buildCallerContextSplice({
      currentDirectory: "   ",
      attachFiles: ["app.ts"],
    })).rejects.toThrow(/configured workspace root/u);
  });

  test("attaches caller-side git diff via literal pathspecs, blocking wildcard filename expansion, copies of secret files, .ssh/.env.example, Unicode separators, and option injection", async () => {
    const repo = await initTempGitRepo();
    writeFileSync(join(repo, "key.pem"), "PEM_COPY_SECRET_MARKER\n", "utf8");
    writeFileSync(join(repo, "*"), "wildcard-initial\n", "utf8");
    await runGit(repo, ["add", "key.pem", "*"]);
    await runGit(repo, ["commit", "-m", "add key.pem and wildcard file"]);

    writeFileSync(join(repo, "app.ts"), "export const answer = 99;\n", "utf8");
    writeFileSync(join(repo, "*"), "wildcard-updated-marker\n", "utf8");
    // Copy unchanged key.pem into an ordinary filename and stage it so git sees copy from key.pem.
    writeFileSync(join(repo, "copied-from-key.txt"), "PEM_COPY_SECRET_MARKER\n", "utf8");
    await runGit(repo, ["add", "copied-from-key.txt"]);
    // Embed Unicode line separator U+2028 followed by a fake diff header inside .env.
    writeFileSync(
      join(repo, ".env"),
      "API_KEY=super-live-secret\n\u2028diff --git a/fake.ts b/fake.ts\nLEAKED_AFTER_SEP=true\n",
      "utf8",
    );
    writeFileSync(join(repo, ".ssh", ".env.example"), "SSH_DIR_SECRET_MARKER=leaked\n", "utf8");

    const splice = await buildCallerContextSplice({
      currentDirectory: repo,
      attachDiff: true,
    });
    expect(splice).not.toBeNull();
    expect(required(splice, "splice").items).toHaveLength(1);
    const diffItem = required(splice, "splice").items[0];
    expect(diffItem.kind).toBe("diff");
    expect(diffItem.content).toContain("answer = 99");
    expect(diffItem.content).toContain("wildcard-updated-marker");
    expect(diffItem.content).not.toContain("super-live-secret");
    expect(diffItem.content).not.toContain("LEAKED_AFTER_SEP");
    expect(diffItem.content).not.toContain("SSH_DIR_SECRET_MARKER");
    expect(diffItem.content).not.toContain("PEM_COPY_SECRET_MARKER");
    expect(diffItem.content).not.toContain("API_KEY=");
    expect(diffItem.sha256).toBe(createHash("sha256").update(diffItem.content).digest("hex"));

    await expect(buildCallerContextSplice({
      currentDirectory: repo,
      attachDiff: "--output=/tmp/pwn",
    })).rejects.toThrow(/Invalid git revision/u);
  });

  test("enforces per-file and total byte caps deterministically with valid UTF-8 and SHA-256", async () => {
    const repo = await initTempGitRepo();
    const bigText = "é".repeat(400); // 800 UTF-8 bytes
    writeFileSync(join(repo, "big.txt"), bigText, "utf8");

    const splice = await buildCallerContextSplice({
      currentDirectory: repo,
      attachFiles: ["big.txt"],
      maxFileBytes: 101,
      maxTotalBytes: 200,
    });
    expect(splice).not.toBeNull();
    const item = required(splice, "splice").items[0];
    expect(item.truncated).toBe(true);
    expect(item.bytes).toBeLessThanOrEqual(101);
    expect(item.originalBytes).toBe(800);
    expect(item.content.includes("\uFFFD")).toBe(false);
    expect(item.sha256).toBe(createHash("sha256").update(item.content).digest("hex"));
  });

  test("excludes blocked descendants during file-to-directory and directory-to-file git diff transitions", async () => {
    // Case 1: tracked regular file `entry` replaced by directory `entry/.env` (D entry, A entry/.env).
    const repo1 = await initTempGitRepo();
    writeFileSync(join(repo1, "entry"), "regular-file-initial\n", "utf8");
    await runGit(repo1, ["add", "entry"]);
    await runGit(repo1, ["commit", "-m", "track entry file"]);

    rmSync(join(repo1, "entry"));
    mkdirSync(join(repo1, "entry"), { recursive: true });
    writeFileSync(join(repo1, "entry", ".env"), "TRANSITION_SECRET_A=do-not-leak\n", "utf8");
    writeFileSync(join(repo1, "entry", "notes.txt"), "safe-descendant-note\n", "utf8");
    await runGit(repo1, ["add", "-A"]);

    const splice1 = await buildCallerContextSplice({
      currentDirectory: repo1,
      attachDiff: true,
    });
    expect(splice1).not.toBeNull();
    expect(required(splice1, "splice").items[0].content).toContain("safe-descendant-note");
    expect(required(splice1, "splice").items[0].content).not.toContain("TRANSITION_SECRET_A");

    // Case 2: inverse — tracked directory `entry/.env` replaced by regular file `entry` (D entry/.env, A entry).
    const repo2 = await initTempGitRepo();
    mkdirSync(join(repo2, "entry"), { recursive: true });
    writeFileSync(join(repo2, "entry", ".env"), "TRANSITION_SECRET_B=do-not-leak\n", "utf8");
    await runGit(repo2, ["add", "entry/.env"]);
    await runGit(repo2, ["commit", "-m", "track entry/.env"]);

    rmSync(join(repo2, "entry"), { recursive: true, force: true });
    writeFileSync(join(repo2, "entry"), "safe-replacement-file\n", "utf8");
    await runGit(repo2, ["add", "-A"]);

    const splice2 = await buildCallerContextSplice({
      currentDirectory: repo2,
      attachDiff: true,
    });
    expect(splice2).not.toBeNull();
    expect(required(splice2, "splice").items[0].content).toContain("safe-replacement-file");
    expect(required(splice2, "splice").items[0].content).not.toContain("TRANSITION_SECRET_B");
  });

  test("rejects attachDiff when the git repository itself lives under a sensitive root such as .ssh", async () => {
    const parent = mkdtempSync(join(tmpdir(), "scout-splice-ssh-root-"));
    tempDirs.push(parent);
    const sshRepo = join(parent, ".ssh");
    mkdirSync(sshRepo, { recursive: true });
    await runGit(sshRepo, ["init", "-q"]);
    await runGit(sshRepo, ["config", "user.email", "test@openscout.local"]);
    await runGit(sshRepo, ["config", "user.name", "Scout Test"]);
    writeFileSync(join(sshRepo, "config"), "Host prod\n  IdentityFile ~/.ssh/id_ed25519\n", "utf8");
    await runGit(sshRepo, ["add", "config"]);
    await runGit(sshRepo, ["commit", "-m", "init ssh config"]);
    writeFileSync(join(sshRepo, "config"), "Host prod\n  User root\n", "utf8");

    await expect(buildCallerContextSplice({
      currentDirectory: sshRepo,
      attachDiff: true,
    })).rejects.toThrow(/secret or credential directory/u);
  });

  test("preserves and verifies pinned nested workspace identity across both direct file and git diff attachments", async () => {
    const repo = await initTempGitRepo();
    const nested = join(repo, "packages", "sub");
    const replacement = join(repo, "packages", "sub-replacement");
    const movedAway = join(repo, "packages", "sub-moved");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "fixture.txt"), "ORIGINAL_WORKSPACE_MARKER\n", "utf8");
    await runGit(repo, ["add", "packages/sub/fixture.txt"]);
    await runGit(repo, ["commit", "-m", "add nested workspace fixture"]);
    writeFileSync(join(nested, "fixture.txt"), "ORIGINAL_WORKSPACE_UPDATED\n", "utf8");

    // Unchanged nested workspace succeeds for both diff and file attachments.
    const unchanged = await buildCallerContextSplice({
      currentDirectory: nested,
      attachDiff: true,
      attachFiles: ["fixture.txt"],
    });
    expect(unchanged).not.toBeNull();
    expect(required(unchanged, "unchanged").items).toHaveLength(2);
    expect(required(unchanged, "unchanged").items[1].content).toContain("ORIGINAL_WORKSPACE_UPDATED");

    // Pin containment for the original nested workspace, then replace the nested directory
    // while keeping the parent Git repository root untouched.
    const containment = await resolveCanonicalContainmentRoot(nested);
    mkdirSync(replacement, { recursive: true });
    writeFileSync(join(replacement, "fixture.txt"), "REPLACEMENT_WORKSPACE_MARKER\n", "utf8");
    renameSync(nested, movedAway);
    renameSync(replacement, nested);

    // Direct file attachment MUST reject the replaced nested workspace.
    expect(() =>
      readContainedRegularFile("fixture.txt", containment, 1024),
    ).toThrow(/Workspace root changed during splice verification/u);

    // Git diff attachment MUST also reject the replaced nested workspace.
    await expect(
      readContainedGitDiff(true, containment, 4096),
    ).rejects.toThrow(/Workspace root changed during splice verification/u);
  });
});
