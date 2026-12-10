import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  issueWorkloadAuthorizationGrant,
  loadHostedWagConfig,
  loadOrCreateWorkloadSigningKeySet,
  readAgentWorkloadIds,
  requestHostedWorkloadGrant,
  resolveBrokerControlUrl,
  resolveOrCreateAgentWorkloadId,
  resolveWorkloadIdsPath,
  resolveWorkloadSigningKeyPath,
  rotateWorkloadSigningKeySet,
  workloadSigningJwks,
  type WorkloadSigningKeySet,
  type WorkloadSigningKeyStoreOptions,
} from "@openscout/runtime";
import {
  verifyWorkloadGrantWithJwks,
  WORKLOAD_GRANT_DEFAULT_TTL_SECONDS,
  type WorkloadGrantJwks,
} from "@openscout/protocol";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const WAG_USAGE = [
  "Usage: scout wag <subcommand> [options]",
  "",
  "Subcommands:",
  "  status [--json]                               Show local WAG issuer & hosted id.openscout.app status",
  "  jwks [--json]                                 Print local public ES256 JWKS (/.well-known/jwks.json)",
  "  rotate [--json]                               Rotate the local ES256 signing key (keeps <= 2 grace keys)",
  "  workload-id <workload> [--create] [--json]    Show or create an immutable opaque wl_... workload ID",
  "  mint --sub <wl_...> --aud <url> [options]     Mint a short-lived oauth-wag+jwt (local or --hosted)",
  "  verify <jwt> --aud <url> [options]            Verify an oauth-wag+jwt offline against local or file JWKS",
  "",
  "WAG is for systematic workloads (executionMode='workload'), not ad-hoc operator work.",
  "Hosted issuer config lives in ~/.openscout/config.json under `wag` (never store raw tokens in config).",
].join("\n");

export type WagCommandDeps = {
  identityLocation?: WorkloadSigningKeyStoreOptions;
  configPath?: string;
  fetchImpl?: typeof fetch;
};

function readKeySetIfPresent(location?: WorkloadSigningKeyStoreOptions): WorkloadSigningKeySet | null {
  const keyPath = resolveWorkloadSigningKeyPath(location);
  if (!existsSync(keyPath)) return null;
  return loadOrCreateWorkloadSigningKeySet(location);
}

function defaultLocalIssuerUrl(ctx: ScoutCommandContext): string {
  return ctx.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
}

export async function runWagCommand(
  ctx: ScoutCommandContext,
  args: string[],
  deps: WagCommandDeps = {},
): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.output.writeText(WAG_USAGE);
    return;
  }

  const location = deps.identityLocation;
  const hostedConfig = loadHostedWagConfig({ configPath: deps.configPath, env: ctx.env });

  if (sub === "status") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: { help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout wag status [--json]");
      return;
    }
    const keyPath = resolveWorkloadSigningKeyPath(location);
    const keySet = readKeySetIfPresent(location);
    const workloadIdsPath = resolveWorkloadIdsPath(location);
    const workloadIds = existsSync(workloadIdsPath) ? readAgentWorkloadIds(location) : {};
    const localIssuer = defaultLocalIssuerUrl(ctx);
    const payload = {
      local: {
        issuer: localIssuer,
        jwksUrl: `${localIssuer}/.well-known/jwks.json`,
        keyPath,
        initialized: Boolean(keySet),
        activeKid: keySet?.active.kid ?? null,
        graceKeyCount: keySet?.previous.length ?? 0,
        workloadIdCount: Object.keys(workloadIds).length,
      },
      hosted: {
        configured: Boolean(hostedConfig.hostedIssuer),
        issuer: hostedConfig.hostedIssuer ?? null,
        jwksUrl: hostedConfig.hostedIssuer ? `${hostedConfig.hostedIssuer}/.well-known/jwks.json` : null,
        delegationTokenEnv: hostedConfig.delegationTokenEnv,
        delegationTokenPresent: Boolean(hostedConfig.delegationToken),
        error: hostedConfig.error ?? null,
      },
    };
    ctx.output.writeValue(payload, (data) => {
      const lines = [
        `Local WAG issuer:  ${data.local.issuer}`,
        `  active kid:      ${data.local.activeKid ?? "(not initialized)"}`,
        `  grace keys:      ${data.local.graceKeyCount}`,
        `  workload IDs:    ${data.local.workloadIdCount}`,
        `Hosted WAG issuer: ${data.hosted.issuer ?? "(not configured)"}`,
        `  delegation env:  ${data.hosted.delegationTokenEnv} (${data.hosted.delegationTokenPresent ? "set" : "unset"})`,
      ];
      if (data.hosted.error) {
        lines.push(`  config warning:  ${data.hosted.error}`);
      }
      return lines.join("\n");
    });
    return;
  }

  if (sub === "jwks") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        help: { type: "boolean", short: "h" },
        init: { type: "boolean" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout wag jwks [--init] [--json]");
      return;
    }
    const keySet = values.init
      ? loadOrCreateWorkloadSigningKeySet(location)
      : readKeySetIfPresent(location);
    const jwks: WorkloadGrantJwks = keySet ? workloadSigningJwks(keySet) : { keys: [] };
    ctx.output.writeValue(jwks, (data) => JSON.stringify(data, null, 2));
    return;
  }

  if (sub === "rotate") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: { help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout wag rotate [--json]");
      return;
    }
    const rotated = rotateWorkloadSigningKeySet(location);
    const payload = {
      activeKid: rotated.active.kid,
      graceKids: rotated.previous.map((entry) => entry.kid),
      keyPath: resolveWorkloadSigningKeyPath(location),
    };
    ctx.output.writeValue(
      payload,
      (data) =>
        `Rotated local WAG signing key: active=${data.activeKid}, grace=[${data.graceKids.join(", ")}]`,
    );
    return;
  }

  if (sub === "workload-id") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        create: { type: "boolean" },
      },
    });
    if (values.help || positionals.length !== 1) {
      ctx.output.writeText("Usage: scout wag workload-id <workload> [--create] [--json]");
      if (!values.help) {
        throw new ScoutCliError("Expected exactly one <workload> argument.");
      }
      return;
    }
    const agentId = positionals[0]!.trim();
    if (values.create) {
      const resolved = resolveOrCreateAgentWorkloadId(agentId, location);
      ctx.output.writeValue(
        resolved,
        (data) => `${data.agentId}  ${data.workloadId}${data.created ? "  (created)" : ""}`,
      );
      return;
    }
    const existing = readAgentWorkloadIds(location);
    const workloadId = Object.prototype.hasOwnProperty.call(existing, agentId) ? existing[agentId] : undefined;
    if (!workloadId) {
      throw new ScoutCliError(`No workload ID recorded for '${agentId}'. Pass --create to assign an immutable wl_... ID.`);
    }
    ctx.output.writeValue(
      { agentId, workloadId, created: false },
      (data) => `${data.agentId}  ${data.workloadId}`,
    );
    return;
  }

  if (sub === "mint") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        help: { type: "boolean", short: "h" },
        sub: { type: "string" },
        aud: { type: "string" },
        scope: { type: "string" },
        ttl: { type: "string" },
        issuer: { type: "string" },
        nickname: { type: "string" },
        hosted: { type: "boolean" },
      },
    });
    if (values.help) {
      ctx.output.writeText(
        "Usage: scout wag mint --sub <wl_...> --aud <url> [--scope <scopes>] [--ttl <sec>] [--issuer <url>] [--nickname <name>] [--hosted] [--json]",
      );
      return;
    }
    if (!values.sub?.trim() || !values.aud?.trim()) {
      throw new ScoutCliError("Both --sub <wl_...> and --aud <url> are required.");
    }
    let ttlSeconds = WORKLOAD_GRANT_DEFAULT_TTL_SECONDS;
    if (values.ttl !== undefined) {
      if (!/^\d+$/.test(values.ttl.trim())) {
        throw new ScoutCliError("--ttl must be a positive integer (1..300 seconds).");
      }
      ttlSeconds = Number.parseInt(values.ttl.trim(), 10);
    }

    if (values.hosted) {
      if (hostedConfig.error) {
        throw new ScoutCliError(hostedConfig.error);
      }
      const issuerUrl = values.issuer?.trim() || hostedConfig.hostedIssuer;
      if (!issuerUrl) {
        throw new ScoutCliError(
          "No hosted WAG issuer configured. Set wag.hostedIssuer in ~/.openscout/config.json or pass --issuer https://id.openscout.app/m/m_...",
        );
      }
      if (!hostedConfig.delegationToken) {
        throw new ScoutCliError(
          `Hosted WAG delegation token not set in env var ${hostedConfig.delegationTokenEnv}.`,
        );
      }
      const minted = await requestHostedWorkloadGrant({
        issuerUrl,
        delegationToken: hostedConfig.delegationToken,
        sub: values.sub.trim(),
        aud: values.aud.trim(),
        scope: values.scope,
        ttlSeconds,
        nickname: values.nickname,
        fetchImpl: deps.fetchImpl,
      });
      ctx.output.writeValue(minted, (data) => data.assertion);
      return;
    }

    const issuer = values.issuer?.trim() || defaultLocalIssuerUrl(ctx);
    const keySet = loadOrCreateWorkloadSigningKeySet(location);
    const issued = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject: values.sub.trim(),
      audience: values.aud.trim(),
      scope: values.scope,
      ttlSeconds,
      nickname: values.nickname,
      allowLoopbackHttp: true,
    });
    const payload = {
      assertion: issued.assertion,
      issuer: issued.claims.iss,
      kid: issued.header.kid,
      sub: issued.claims.sub,
      aud: issued.claims.aud,
      iat: issued.claims.iat,
      exp: issued.claims.exp,
      jti: issued.claims.jti,
      ...(issued.claims.scope ? { scope: issued.claims.scope } : {}),
    };
    ctx.output.writeValue(payload, (data) => data.assertion);
    return;
  }

  if (sub === "verify") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        aud: { type: "string" },
        iss: { type: "string" },
        "jwks-file": { type: "string" },
      },
    });
    if (values.help) {
      ctx.output.writeText("Usage: scout wag verify <jwt> --aud <url> [--iss <url>] [--jwks-file <path>] [--json]");
      return;
    }
    const token = positionals[0]?.trim();
    if (!token || !values.aud?.trim()) {
      throw new ScoutCliError("Usage: scout wag verify <jwt> --aud <url> [--iss <url>] [--jwks-file <path>]");
    }
    let jwks: WorkloadGrantJwks;
    if (values["jwks-file"]) {
      jwks = JSON.parse(readFileSync(values["jwks-file"], "utf8")) as WorkloadGrantJwks;
    } else {
      const keySet = readKeySetIfPresent(location);
      if (!keySet) {
        throw new ScoutCliError("Local WAG signing keys are not initialized; pass --jwks-file <path>.");
      }
      jwks = workloadSigningJwks(keySet);
    }
    const expectedIssuer = values.iss?.trim() || defaultLocalIssuerUrl(ctx);
    const verified = await verifyWorkloadGrantWithJwks(token, jwks, {
      expectedIssuer,
      expectedAudience: values.aud.trim(),
      allowLoopbackHttp: true,
    });
    ctx.output.writeValue(
      { ok: true, header: verified.header, claims: verified.claims },
      (data) =>
        `Verified oauth-wag+jwt: sub=${data.claims.sub} iss=${data.claims.iss} aud=${data.claims.aud} kid=${data.header.kid}${data.claims.scope ? ` scope=${data.claims.scope}` : ""}`,
    );
    return;
  }

  throw new ScoutCliError(`Unknown wag subcommand '${sub}'. Run 'scout wag --help'.`);
}
