import { describe, expect, test } from "bun:test";

import {
  CHECKPOINT_SCHEMA,
  deriveCheckpointMissingFlags,
  isForbiddenCheckpointPath,
  isFullGitOid,
  isSafeCheckpointAssetPath,
  isSafeCheckpointCwd,
  sanitizeGitRemoteHint,
  serializeCheckpoint,
  validateCheckpoint,
  type ScoutCheckpoint,
} from "./checkpoint.js";

const FULL_SHA1_HEAD = "049929c7a1b2c3d4e5f60718293a4b5c6d7e8f90";
const FULL_SHA1_BASE = "111122223333444455556666777788889999aaaa";
const FULL_SHA1_BLOB = "abcdef0123456789abcdef0123456789abcdef01";
const FULL_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeValidCheckpoint(overrides: Partial<ScoutCheckpoint> = {}): ScoutCheckpoint {
  const base: ScoutCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1764790000000,
    subject: {
      vcs: "git",
      objectFormat: "sha1",
      head: FULL_SHA1_HEAD,
      base: FULL_SHA1_BASE,
      remotes: ["github.com/openscout-app/scout"],
      branch: "feat-checkpoint",
      dirty: false,
    },
    checks: [
      {
        command: "bun test",
        cwd: ".",
        exitCode: 0,
        revision: FULL_SHA1_HEAD,
        evidence: "observed",
        durationMs: 1250,
      },
    ],
    assets: [
      {
        path: "docs/screens/home.png",
        sha256: FULL_SHA256,
        mediaType: "image/png",
        byteSize: 48211,
        gitBlob: FULL_SHA1_BLOB,
      },
    ],
    source: {
      kind: "session",
      harness: "codex",
      nativeSessionId: "ses-123",
      model: "gpt-6.2-astra",
    },
    note: "Verified unit tests on clean HEAD.",
    missing: [],
  };

  return { ...base, ...overrides };
}

describe("checkpoint protocol", () => {
  test("validates a clean checkpoint and preserves canonical JSON serialization", () => {
    const checkpoint = makeValidCheckpoint();
    const res = validateCheckpoint(checkpoint);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const jsonA = serializeCheckpoint(res.checkpoint);
    const jsonB = serializeCheckpoint(JSON.parse(jsonA));
    expect(jsonA).toBe(jsonB);
    expect(jsonA.endsWith("\n")).toBe(true);
  });

  test("validates sha256 repositories and reserved cloud run source arm", () => {
    const checkpoint = makeValidCheckpoint({
      subject: {
        vcs: "git",
        objectFormat: "sha256",
        head: FULL_SHA256,
        base: null,
        remotes: [],
        branch: null,
        dirty: false,
      },
      checks: [
        {
          command: "bun test",
          cwd: "packages/protocol",
          exitCode: 0,
          revision: FULL_SHA256,
          evidence: "observed",
          durationMs: 420,
        },
      ],
      assets: [],
      source: {
        kind: "run",
        provider: "codex-cloud",
        runId: "run_987",
        attempt: "2",
        model: "gpt-6.2-astra",
      },
      note: null,
      missing: ["base_unknown"],
    });

    const res = validateCheckpoint(checkpoint);
    expect(res.ok).toBe(true);
  });

  test("rejects abbreviated OIDs and mismatched check revisions", () => {
    expect(isFullGitOid("049929c7", "sha1")).toBe(false);
    expect(isFullGitOid(FULL_SHA1_HEAD, "sha1")).toBe(true);
    expect(isFullGitOid(FULL_SHA256, "sha256")).toBe(true);

    const shortHead = makeValidCheckpoint({
      subject: {
        ...makeValidCheckpoint().subject,
        head: "049929c7",
      },
    });
    const resShort = validateCheckpoint(shortHead);
    expect(resShort.ok).toBe(false);

    const wrongRev = makeValidCheckpoint({
      checks: [
        {
          command: "bun test",
          cwd: ".",
          exitCode: 0,
          revision: FULL_SHA1_BASE,
          evidence: "observed",
          durationMs: 100,
        },
      ],
    });
    const resWrong = validateCheckpoint(wrongRev);
    expect(resWrong.ok).toBe(false);
    if (!resWrong.ok) {
      expect(resWrong.errors.some((e) => e.includes("must match subject.head"))).toBe(true);
    }
  });

  test("enforces missing flag consistency for dirty trees, unbound checks, and absent checks", () => {
    const dirtyUnbound = makeValidCheckpoint({
      subject: {
        ...makeValidCheckpoint().subject,
        base: null,
        dirty: true,
      },
      checks: [
        {
          command: "bun test",
          cwd: ".",
          exitCode: 0,
          revision: null,
          evidence: "observed",
          durationMs: 500,
        },
      ],
      missing: ["base_unknown", "worktree_dirty", "check_unbound"],
    });
    expect(validateCheckpoint(dirtyUnbound).ok).toBe(true);

    const wrongMissing = { ...dirtyUnbound, missing: [] };
    const res = validateCheckpoint(wrongMissing);
    expect(res.ok).toBe(false);

    expect(deriveCheckpointMissingFlags({ base: null, dirty: true }, [])).toEqual([
      "base_unknown",
      "no_checks",
      "worktree_dirty",
    ]);
  });

  test("rejects unexpected verdict fields like approved or milestone", () => {
    const withVerdict = { ...makeValidCheckpoint(), approved: true, milestone: "landed" };
    const res = validateCheckpoint(withVerdict);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes("unexpected top-level field: approved"))).toBe(true);
    }
  });

  test("enforces safe repo-relative asset paths and blocks secret/runtime segments", () => {
    expect(isSafeCheckpointAssetPath("docs/preview.png")).toBe(true);
    expect(isSafeCheckpointAssetPath("/Users/art/dev/shot.png")).toBe(false);
    expect(isSafeCheckpointAssetPath("../outside.png")).toBe(false);
    expect(isSafeCheckpointAssetPath(".env.local")).toBe(false);
    expect(isSafeCheckpointAssetPath(".openscout/state.json")).toBe(false);
    expect(isSafeCheckpointAssetPath("config/api_token.txt")).toBe(false);
    expect(isSafeCheckpointAssetPath("keys/deploy.pem")).toBe(false);
    expect(isForbiddenCheckpointPath("/Users/art/.ssh/id_ed25519")).toBe(true);

    expect(isSafeCheckpointCwd(".")).toBe(true);
    expect(isSafeCheckpointCwd("packages/runtime")).toBe(true);
    expect(isSafeCheckpointCwd("/tmp")).toBe(false);
    expect(isSafeCheckpointCwd("../other")).toBe(false);
  });

  test("sanitizes git remote hints and drops credentials, local paths, and .local hostnames", () => {
    expect(sanitizeGitRemoteHint("git@github.com:openscout-app/scout.git")).toBe("github.com/openscout-app/scout");
    expect(sanitizeGitRemoteHint("https://ghp_secret@github.com/openscout-app/scout.git")).toBe(
      "github.com/openscout-app/scout",
    );
    expect(sanitizeGitRemoteHint("ssh://git@gitlab.com/team/repo.git")).toBe("gitlab.com/team/repo");
    expect(sanitizeGitRemoteHint("/Users/art/dev/openscout/scout")).toBeNull();
    expect(sanitizeGitRemoteHint("file:///Users/art/dev/openscout/scout")).toBeNull();
    expect(sanitizeGitRemoteHint("ssh://art@arts-mini.local/repo.git")).toBeNull();
    expect(sanitizeGitRemoteHint("http://127.0.0.1:8080/org/repo.git")).toBeNull();
  });
});
