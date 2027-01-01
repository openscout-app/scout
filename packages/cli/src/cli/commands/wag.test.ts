import { required } from "../errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CANONICAL_MCP_AUDIENCE } from "@openscout/protocol";

import type { ScoutCommandContext } from "../context.ts";
import { runWagCommand } from "./wag.ts";

const HOSTED_ISSUER = "https://id.openscout.app/m/m_0123456789abcdef01234567";
const DELEGATION_TOKEN = "oswid_secret_token_must_never_appear_in_output";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(env: NodeJS.ProcessEnv = {}, outputMode: "plain" | "json" = "json"): {
  ctx: ScoutCommandContext;
  stdout: string[];
} {
  const stdout: string[] = [];
  const ctx: ScoutCommandContext = {
    cwd: process.cwd(),
    env,
    outputMode,
    output: {
      mode: outputMode,
      writeText: (text: string) => {
        stdout.push(text);
      },
      writeValue: <T>(value: T, formatPlain?: (val: T) => string) => {
        if (outputMode === "json") {
          stdout.push(JSON.stringify(value));
        } else {
          stdout.push(formatPlain ? formatPlain(value) : JSON.stringify(value));
        }
      },
    } as unknown as ScoutCommandContext["output"],
    stderr: () => {},
  } as unknown as ScoutCommandContext;
  return { ctx, stdout };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = required(tempDirs.pop(), "tempDirs.pop");
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scout wag CLI command", () => {
  test("status, jwks, rotate, workload-id, mint, and verify work end-to-end without leaking delegation tokens", async () => {
    const dir = makeTempDir("scout-wag-cli-");
    const identityHome = join(dir, "identity");
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ wag: { hostedIssuer: HOSTED_ISSUER } }));
    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110",
      OPENSCOUT_WAG_DELEGATION_TOKEN: DELEGATION_TOKEN,
    };
    const deps = { identityLocation: { directory: identityHome }, configPath };

    // 1. status reports hosted config cleanly and NEVER prints the delegation token.
    const s1 = makeCtx(env, "json");
    await runWagCommand(s1.ctx, ["status"], deps);
    const statusRaw = s1.stdout.join("\n");
    expect(statusRaw).not.toContain(DELEGATION_TOKEN);
    const status = JSON.parse(statusRaw);
    expect(status.local.initialized).toBe(false);
    expect(status.hosted.configured).toBe(true);
    expect(status.hosted.delegationTokenPresent).toBe(true);

    // 2. workload-id --create assigns an immutable wl_... ID.
    const w1 = makeCtx(env, "json");
    await runWagCommand(w1.ctx, ["workload-id", "reviewer", "--create"], deps);
    const wl1 = JSON.parse(w1.stdout[0]);
    expect(wl1.workloadId).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(wl1.created).toBe(true);

    const w2 = makeCtx(env, "json");
    await runWagCommand(w2.ctx, ["workload-id", "reviewer"], deps);
    const wl2 = JSON.parse(w2.stdout[0]);
    expect(wl2.workloadId).toBe(wl1.workloadId);

    // Inherited Object.prototype property names like "constructor" must not spoof persisted workload IDs.
    const wCtorMissing = makeCtx(env, "json");
    await expect(runWagCommand(wCtorMissing.ctx, ["workload-id", "constructor"], deps)).rejects.toThrow("No workload ID recorded");
    const wCtorCreate = makeCtx(env, "json");
    await runWagCommand(wCtorCreate.ctx, ["workload-id", "constructor", "--create"], deps);
    expect(JSON.parse(wCtorCreate.stdout[0]).workloadId).toMatch(/^wl_[a-f0-9]{32}$/);

    // 3. mint locally and verify offline against local JWKS.
    const m1 = makeCtx(env, "json");
    await runWagCommand(
      m1.ctx,
      ["mint", "--sub", wl1.workloadId, "--aud", "http://127.0.0.1:43199", "--scope", "mcp:core", "--ttl", "120"],
      deps,
    );
    const minted = JSON.parse(m1.stdout[0]);
    expect(minted.assertion.split(".")).toHaveLength(3);
    expect(minted.exp - minted.iat).toBe(120);

    const v1 = makeCtx(env, "json");
    await runWagCommand(v1.ctx, ["verify", minted.assertion, "--aud", "http://127.0.0.1:43199"], deps);
    const verified = JSON.parse(v1.stdout[0]);
    expect(verified.ok).toBe(true);
    expect(verified.claims.sub).toBe(wl1.workloadId);
    expect(verified.claims.scope).toBe("mcp:core");

    // 4. rotate keeps previous key in JWKS so minted assertion still verifies.
    const r1 = makeCtx(env, "json");
    await runWagCommand(r1.ctx, ["rotate"], deps);
    const rotated = JSON.parse(r1.stdout[0]);
    expect(rotated.activeKid).not.toBe(minted.kid);
    expect(rotated.graceKids).toContain(minted.kid);

    const j1 = makeCtx(env, "json");
    await runWagCommand(j1.ctx, ["jwks"], deps);
    const jwks = JSON.parse(j1.stdout[0]);
    expect(jwks.keys).toHaveLength(2);
    expect("d" in jwks.keys[0]).toBe(false);

    // 5. mint --hosted sends to id.openscout.app/m/.../v1/assertions with Bearer oswid_...
    const mh = makeCtx(env, "json");
    await runWagCommand(
      mh.ctx,
      ["mint", "--hosted", "--sub", wl1.workloadId, "--aud", CANONICAL_MCP_AUDIENCE, "--scope", "mcp:core"],
      {
        ...deps,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          expect(String(url)).toBe(`${HOSTED_ISSUER}/v1/assertions`);
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${DELEGATION_TOKEN}`);
          return Response.json({
            assertion: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ3bF8xIn0.c2ln",
            issuer: HOSTED_ISSUER,
            kid: "hk-1234567890abcdef",
            sub: wl1.workloadId,
            aud: CANONICAL_MCP_AUDIENCE,
            iat: 1000,
            exp: 1120,
            jti: "jti-hosted-cli",
            scope: "mcp:core",
          });
        }) as typeof fetch,
      },
    );
    const hostedMinted = JSON.parse(mh.stdout[0]);
    expect(hostedMinted.issuer).toBe(HOSTED_ISSUER);
    expect(hostedMinted.kid).toBe("hk-1234567890abcdef");
  });
});
