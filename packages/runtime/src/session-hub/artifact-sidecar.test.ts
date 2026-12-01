import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HUB_MAX_BLOB_BYTES } from "@openscout/protocol";

import { execSystemFile } from "../system-probes/exec.js";
import { ArtifactSidecar, classifyArtifactPath } from "./artifact-sidecar.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function minimalPngBuffer(width = 320, height = 240): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("artifact-sidecar", () => {
  test("enforces strict allowlist and denylist for secret/key/system paths", () => {
    expect(classifyArtifactPath("/repo/out/screen.png", "/repo")).toEqual({
      allowed: true,
      format: "image",
      mediaType: "image/png",
    });
    expect(classifyArtifactPath("/repo/out/flow.arc.json", "/repo")).toEqual({
      allowed: true,
      format: "arc",
      mediaType: "application/vnd.openscout.arc+json",
    });
    expect(classifyArtifactPath("/repo/out/demo.mp4", "/repo").format).toBe("video");
    expect(classifyArtifactPath("/repo/out/report.html", "/repo").format).toBe("html");
    expect(classifyArtifactPath("/repo/out/notes.md", "/repo").format).toBe("markdown");
    expect(classifyArtifactPath("/repo/out/spec.pdf", "/repo").format).toBe("document");

    // Non-allowlisted extensions
    expect(classifyArtifactPath("/repo/src/index.ts", "/repo").allowed).toBe(false);
    expect(classifyArtifactPath("/repo/package.json", "/repo").allowed).toBe(false);

    // Denylisted secrets, keys, env files, and system folders (even with allowed suffixes!)
    const deniedPaths = [
      "/repo/.env",
      "/repo/.env.local",
      "/repo/.env.md",
      "/repo/tls/server.pem",
      "/repo/tls/private.key",
      "/repo/certs/client.p12",
      "/repo/docs/aws-credentials.pdf",
      "/repo/docs/prod-secret-notes.md",
      "/repo/secrets/diagram.png",
      "/repo/.ssh/id_ed25519.md",
      "/repo/node_modules/pkg/README.md",
      "/repo/.git/README.md",
    ];
    for (const p of deniedPaths) {
      expect(classifyArtifactPath(p, "/repo").allowed, p).toBe(false);
    }
  });

  test("rejects .gitignore matches, escaping symlinks, and >10 MiB files", async () => {
    const repo = makeTempDir("scout-art-rules-");
    const outside = makeTempDir("scout-art-outside-");

    writeFileSync(join(repo, ".gitignore"), "ignored-dir/\n*.draft.md\n", "utf8");
    mkdirSync(join(repo, "ignored-dir"), { recursive: true });
    writeFileSync(join(repo, "ignored-dir", "chart.png"), minimalPngBuffer());
    writeFileSync(join(repo, "notes.draft.md"), "# draft\n");
    writeFileSync(join(outside, "escape.md"), "# outside\n");
    symlinkSync(join(outside, "escape.md"), join(repo, "linked.md"));

    // Create a file just over the 10 MiB cap.
    const hugePath = join(repo, "huge.pdf");
    writeFileSync(hugePath, Buffer.alloc(HUB_MAX_BLOB_BYTES + 1, 0x41));

    let reserveCalls = 0;
    const sidecar = new ArtifactSidecar({
      hubUrl: "https://hub.example.test",
      token: "osbr_test_token",
      fetchImpl: (async () => {
        reserveCalls += 1;
        return new Response(JSON.stringify({ missing: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const result = await sidecar.processPaths({
      sessionId: "sess_rules",
      projectRoot: repo,
      paths: [
        join(repo, "ignored-dir", "chart.png"),
        join(repo, "notes.draft.md"),
        join(repo, "linked.md"),
        hugePath,
        join(repo, ".env"),
      ],
    });

    expect(result.events).toHaveLength(0);
    expect(reserveCalls).toBe(0);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      "ignored by .gitignore",
      "ignored by .gitignore",
      "symlink escapes project root",
      expect.stringContaining("exceeds per-blob limit"),
      "denied env file",
    ]);
  });

  test("supports proxy and signed_put upload modes and deduplicates SHA-256 per session", async () => {
    const repo = makeTempDir("scout-art-upload-");
    const pngPath = join(repo, "preview.png");
    const mdPath = join(repo, "summary.md");
    writeFileSync(pngPath, minimalPngBuffer(640, 480));
    writeFileSync(mdPath, "# Ship summary\nAll checks green.\n");

    const requests: Array<{ url: string; method: string; auth: string | null; custom: string | null; contentType: string | null; size: number }> = [];
    let reserveCount = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);

      if (url.endsWith("/artifacts/reserve")) {
        reserveCount += 1;
        const body = JSON.parse(String(init?.body)) as { blobs: Array<{ sha256: string; mediaType: string }> };
        const missing = body.blobs.map((blob, index) =>
          index === 0
            ? {
                sha256: blob.sha256,
                putPath: `/v1/hub/blobs/${blob.sha256}`,
                upload: { mode: "proxy" as const },
              }
            : {
                sha256: blob.sha256,
                putPath: `/v1/hub/blobs/${blob.sha256}`,
                upload: {
                  mode: "signed_put" as const,
                  url: `https://r2.example.test/upload/${blob.sha256}?sig=abc`,
                  headers: { "x-amz-meta-test": "1" },
                  expiresAt: Date.now() + 60_000,
                },
              },
        );
        return new Response(JSON.stringify({ missing }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      const rawBody = init?.body instanceof Uint8Array ? init.body : Buffer.from(String(init?.body ?? ""));
      requests.push({
        url,
        method,
        auth: headers.get("authorization"),
        custom: headers.get("x-amz-meta-test"),
        contentType: headers.get("content-type"),
        size: rawBody.byteLength,
      });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const sidecar = new ArtifactSidecar({
      hubUrl: "https://hub.example.test",
      token: "osbr_secret_token",
      fetchImpl: fakeFetch,
      now: () => 1_700_000_000_000,
    });

    const first = await sidecar.processPaths({
      sessionId: "sess_upload",
      projectRoot: repo,
      paths: [pngPath, mdPath],
      provenance: "hook",
      gitCommit: "abc1234",
    });

    expect(reserveCount).toBe(1);
    expect(first.uploadedBlobs).toBe(2);
    expect(first.events).toHaveLength(2);
    expect(first.events[0]?.kind).toBe("artifact.ready");
    expect(first.events[0]?.payload.width).toBe(640);
    expect(first.events[0]?.payload.height).toBe(480);
    expect(first.events[0]?.payload.gitCommit).toBe("abc1234");
    expect(first.events[1]?.payload.format).toBe("markdown");

    // Proxy upload includes hub bearer token; signed_put uses presigned headers and does NOT leak hub bearer token.
    const proxyPut = requests.find((r) => r.url.startsWith("https://hub.example.test/v1/hub/blobs/"));
    const signedPut = requests.find((r) => r.url.startsWith("https://r2.example.test/upload/"));
    expect(proxyPut?.auth).toBe("Bearer osbr_secret_token");
    expect(proxyPut?.contentType).toBe("image/png");
    expect(signedPut?.auth).toBeNull();
    expect(signedPut?.custom).toBe("1");
    expect(signedPut?.contentType).toBe("text/markdown");

    // Second run with the same unchanged files must dedupe completely without reserving or uploading again.
    const second = await sidecar.processPaths({
      sessionId: "sess_upload",
      projectRoot: repo,
      paths: [pngPath, mdPath],
    });
    expect(reserveCount).toBe(1);
    expect(second.uploadedBlobs).toBe(0);
    expect(second.dedupedBlobs).toBe(2);
    expect(second.events).toHaveLength(0);
  });

  test("captures compact git diff artifact and emits git.updated", async () => {
    const repo = makeTempDir("scout-art-git-");
    await execSystemFile("git", ["init", "-q"], { cwd: repo, timeoutMs: 5_000 });
    await execSystemFile("git", ["config", "user.email", "test@example.com"], { cwd: repo, timeoutMs: 5_000 });
    await execSystemFile("git", ["config", "user.name", "Test User"], { cwd: repo, timeoutMs: 5_000 });
    writeFileSync(join(repo, "app.txt"), "hello\n", "utf8");
    await execSystemFile("git", ["add", "app.txt"], { cwd: repo, timeoutMs: 5_000 });
    await execSystemFile("git", ["commit", "-q", "-m", "Initial commit"], { cwd: repo, timeoutMs: 5_000 });
    writeFileSync(join(repo, "app.txt"), "hello\nworld\n", "utf8");

    const sidecar = new ArtifactSidecar({
      hubUrl: "https://hub.example.test",
      token: "osbr_git_token",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/artifacts/reserve")) {
          const body = JSON.parse(String(init?.body)) as { blobs: Array<{ sha256: string }> };
          return new Response(
            JSON.stringify({
              missing: body.blobs.map((b) => ({
                sha256: b.sha256,
                putPath: `/v1/hub/blobs/${b.sha256}`,
                upload: { mode: "proxy" },
              })),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const diff = await sidecar.captureGitDiffArtifact({
      sessionId: "sess_git",
      projectRoot: repo,
    });

    expect(diff.diffBytes).toBeGreaterThan(0);
    expect(diff.gitHead).toBeTruthy();
    expect(diff.events.map((e) => e.kind)).toEqual(["artifact.ready", "git.updated"]);
    expect(diff.events[0]?.payload.format).toBe("diff");
  });
});
