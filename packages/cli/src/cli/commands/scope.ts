import { parseScope } from "@openscout/protocol";
import {
  RoleMaterializer,
  loadScopeTaxonomy,
  openGitHubMirrorStore,
  openLocalEveRoleStore,
  openMaterializationStore,
  sliceLiveByScope,
  syncGitHubRepoViaGh,
  toFacetedIssue,
  toFacetedMemory,
  toFacetedPullRequest,
} from "@openscout/runtime";
import { openMemoryStore } from "@openscout/runtime/memory";
import type { ScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";

  const SCOPE_USAGE_LINES = `Usage:
  scout scope validate <expr> [--json]
  scout scope taxonomy [--json]
  scout scope match <expr> [--workspace <id>] [--limit <n>] [--json]
  scout scope sync-github <org/repo> [--workspace <id>] [--limit <n>] [--json]
  scout scope materialize <role-slug> [--force] [--preview] [--workspace <id>] [--json]`;

export const SCOPE_HELP = `${SCOPE_USAGE_LINES}

Inspect composable scope expressions, enforce taxonomy semantics, sync the
local GitHub mirror, and materialize Eve role views:
  - validate     Validate a scope expression against the enforced taxonomy.
  - taxonomy     Show registered axes, allowed enums, and architect extensions.
  - match        Slice local mirrored PRs, issues, and memories matching <expr>.
  - sync-github  Refresh open PRs and issues for <org/repo> into the local SQLite mirror.
  - materialize  Ask the broker to materialize <role-slug>, or run a non-publishing offline --preview.`;

function normalizeFlagArgs(args: string[]): string[] {
  return args.flatMap((arg) => {
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 2) return [arg.slice(0, eq), arg.slice(eq + 1)];
    return [arg];
  });
}

function takeFlags(rawArgs: string[]): {
  positionals: string[];
  json: boolean;
  force: boolean;
  preview: boolean;
  workspaceId: string;
  limit?: number;
} {
  const args = normalizeFlagArgs(rawArgs);
  const positionals: string[] = [];
  let json = false;
  let force = false;
  let preview = false;
  let workspaceId = "default";
  let limit: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--json") {
      json = true;
    } else if (token === "--force") {
      force = true;
    } else if (token === "--preview") {
      preview = true;
    } else if (token === "--workspace") {
      const val = args[++i];
      if (!val) throw new ScoutCliError("--workspace requires a value");
      workspaceId = val;
    } else if (token === "--limit") {
      const val = args[++i];
      const parsed = val ? Number.parseInt(val, 10) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 1) throw new ScoutCliError("--limit requires a positive integer");
      limit = parsed;
    } else if (token === "--help" || token === "-h") {
      positionals.push("--help");
    } else if (token.startsWith("--")) {
      throw new ScoutCliError(`unknown flag: ${token}`);
    } else {
      positionals.push(token);
    }
  }
  return { positionals, json, force, preview, workspaceId, limit };
}

export async function runScopeCommand(context: ScoutCommandContext, rawArgs: string[]): Promise<void> {
  const sub = rawArgs[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    context.stdout(SCOPE_HELP);
    return;
  }

  const flags = takeFlags(rawArgs.slice(1));
  const { positionals, force, preview, workspaceId, limit } = flags;
  const json = flags.json || context.output.mode === "json";
  if (positionals.includes("--help")) {
    context.stdout(SCOPE_HELP);
    return;
  }

  const loadedTax = loadScopeTaxonomy();

  if (sub === "taxonomy") {
    const axes = Array.from(loadedTax.taxonomy.axes.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({
        name: a.name,
        kind: a.kind,
        values: a.values ?? null,
        description: a.description,
      }));
    if (json) {
      context.stdout(
        JSON.stringify(
          {
            path: loadedTax.path,
            error: loadedTax.error,
            axes,
            ruleCount: loadedTax.taxonomy.rules.length,
          },
          null,
          2,
        ),
      );
      return;
    }
    const lines = [
      `Scope taxonomy (${loadedTax.path ? `extended from ${loadedTax.path}` : "built-in defaults"}):`,
      ...axes.map((a) =>
        `  ${a.name.padEnd(10)} ${a.kind.padEnd(5)} ${a.values ? `[${a.values.join(", ")}]` : a.description}`,
      ),
    ];
    context.stdout(lines.join("\n"));
    return;
  }

  if (sub === "validate") {
    const expr = positionals.join(" ").trim();
    if (!expr) throw new ScoutCliError("Usage: scout scope validate <expr>");
    const parsed = parseScope(expr, loadedTax.taxonomy);
    if (json) {
      context.stdout(JSON.stringify(parsed, null, 2));
      if (!parsed.ok) throw new ScoutCliError(parsed.errors[0]?.message ?? "invalid scope expression");
      return;
    }
    if (!parsed.ok) {
      const details = parsed.errors
        .map((e) => (e.suggestion ? `${e.message} Did you mean "${e.suggestion}"?` : e.message))
        .join("\n");
      throw new ScoutCliError(details);
    }
    context.stdout(`ok: ${parsed.normalized} (axes: ${parsed.referencedAxes.join(", ") || "all"})`);
    return;
  }

  if (sub === "sync-github") {
    const repoSlug = positionals[0]?.trim();
    if (!repoSlug || !repoSlug.includes("/")) {
      throw new ScoutCliError("Usage: scout scope sync-github <org/repo> [--limit <n>]");
    }
    const store = openGitHubMirrorStore();
    try {
      const result = await syncGitHubRepoViaGh(store, repoSlug, { workspaceId, limit });
      if (json) {
        context.stdout(JSON.stringify({ repo: repoSlug, ...result }, null, 2));
      } else {
        context.stdout(
          `Synced ${repoSlug}: ${result.prs} open PR(s), ${result.issues} open issue(s)` +
            (result.errors.length > 0 ? ` (${result.errors.length} error(s): ${result.errors.join("; ")})` : ""),
        );
      }
      if (result.errors.length > 0 && result.prs === 0 && result.issues === 0) {
        throw new ScoutCliError(result.errors.join("; "));
      }
    } finally {
      store.close();
    }
    return;
  }

  if (sub === "match") {
    const expr = positionals.join(" ").trim();
    if (!expr) throw new ScoutCliError("Usage: scout scope match <expr> [--limit <n>] [--json]");
    const parsed = parseScope(expr, loadedTax.taxonomy);
    if (!parsed.ok) {
      const first = parsed.errors[0];
      throw new ScoutCliError(first.suggestion ? `${first.message} Did you mean "${first.suggestion}"?` : first.message);
    }
    const ghMirror = openGitHubMirrorStore();
    const memStore = openMemoryStore();
    try {
      const allLive = {
        sessions: [],
        prs: ghMirror.listPullRequests({ workspaceId, state: "OPEN" }).map((pr) => toFacetedPullRequest(pr, loadedTax.taxonomy)),
        issues: ghMirror.listIssues({ workspaceId, state: "OPEN" }).map((i) => toFacetedIssue(i, loadedTax.taxonomy)),
        approvals: [],
        shows: [],
        memories: memStore.listAllActive({ workspaceId }).map((m) => toFacetedMemory(m, loadedTax.taxonomy)),
      };
      const sliced = sliceLiveByScope(expr, allLive, { taxonomy: loadedTax.taxonomy, limitPerKind: limit });
      const collected = {
        github: ghMirror.collectionStatus({ workspaceId }),
        memory: { at: Date.now(), ok: true, coverage: "complete" as const, placement: "portable" as const, itemCount: allLive.memories.length },
        radar: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI; live radar not queried", placement: "edge-only" as const, itemCount: 0 },
        approvals: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI; approvals not queried", placement: "edge-only" as const, itemCount: 0 },
        shows: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI; shows not queried", placement: "portable" as const, itemCount: 0 },
      };
      if (json) {
        context.stdout(
          JSON.stringify(
            {
              expr,
              normalized: sliced.normalizedScope,
              stateHash: sliced.stateHash,
              collected,
              live: sliced.live,
            },
            null,
            2,
          ),
        );
        return;
      }
      const counts = required(sliced.live.counts, "sliced.live.counts");
      const lines = [
        `Scope: ${sliced.normalizedScope}  (stateHash: ${sliced.stateHash})`,
        `Matched: ${counts.prs} PR(s), ${counts.issues} issue(s), ${counts.memories} memor${counts.memories === 1 ? "y" : "ies"}`,
      ];
      for (const pr of sliced.live.prs) lines.push(`  [pr] ${pr.id} — ${pr.title}`);
      for (const issue of sliced.live.issues) lines.push(`  [issue] ${issue.id} — ${issue.title}`);
      for (const mem of sliced.live.memories) lines.push(`  [memory] ${mem.title}${mem.pinned ? " (pinned)" : ""}`);
      context.stdout(lines.join("\n"));
    } finally {
      ghMirror.close();
      memStore.close();
    }
    return;
  }

  if (sub === "materialize") {
    const slug = positionals[0]?.trim();
    if (!slug) throw new ScoutCliError("Usage: scout scope materialize <role-slug> [--force] [--preview] [--json]");

    // Broker owns canonical publication. Only run an offline non-publishing preview (:memory:)
    // when --preview is requested or when the broker is not running.
    if (!preview && !context.env.OPENSCOUT_SCOPE_OFFLINE) {
      const [{ resolveScoutBrokerUrl }, { isConfirmedBrokerAbsentError, requestBrokerJson }] = await Promise.all([
        import("../../lib/core/broker/url.ts"),
        import("../../lib/core/broker/request.ts"),
      ]);
      try {
        const res = await requestBrokerJson<{
          ran: boolean;
          reason: string;
          stage: {
            role: { slug: string; scope: string };
            provenance: { stateHash: string; publishedGeneration: number; lastError?: { message: string } | null };
            materialized: { data: unknown };
          };
        }>(
          resolveScoutBrokerUrl(context.env),
          `/v1/roles/${encodeURIComponent(slug)}/materialize`,
          {
            method: "POST",
            body: JSON.stringify({ force, workspaceId }),
            signal: AbortSignal.timeout(3_000),
          },
          {
            env: context.env,
            fallbackPrefix: "role materialization failed",
            errorClass: "cli",
          },
        );
        if (json) {
          context.stdout(JSON.stringify({ published: true, ...res }, null, 2));
          return;
        }
        context.stdout(
          `Role ${res.stage.role.slug} (${res.stage.role.scope}): published gen=${res.stage.provenance.publishedGeneration} ran=${res.ran} reason=${res.reason} stateHash=${res.stage.provenance.stateHash}`,
        );
        if (res.stage.provenance.lastError) {
          throw new ScoutCliError(`routine failed: ${res.stage.provenance.lastError.message}`);
        }
        if (res.stage.materialized.data) {
          context.stdout(JSON.stringify(res.stage.materialized.data, null, 2));
        }
        return;
      } catch (error) {
        if (!isConfirmedBrokerAbsentError(error)) throw error;
        // Confirmed broker absence (ENOENT / ECONNREFUSED) — fall through to non-publishing offline preview
      }
    }

    const roleStore = openLocalEveRoleStore({ workspaceId, taxonomy: loadedTax.taxonomy });
    const role = await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy });
    if (!role) throw new ScoutCliError(`Eve role "${slug}" not found in ${roleStore.rootDir}`);
    if (role.scopeError || role.configError) {
      throw new ScoutCliError(`Role "${slug}" has invalid config/scope: ${role.configError ?? role.scopeError}`);
    }

    const ghMirror = openGitHubMirrorStore();
    const memStore = openMemoryStore();
    // Non-publishing offline preview uses :memory: so CLI never clobbers broker-published state.
    const matStore = openMaterializationStore({ path: ":memory:" });
    try {
      const allLive = {
        sessions: [],
        prs: ghMirror.listPullRequests({ workspaceId: role.workspaceId, state: "OPEN" }).map((pr) => toFacetedPullRequest(pr, loadedTax.taxonomy)),
        issues: ghMirror.listIssues({ workspaceId: role.workspaceId, state: "OPEN" }).map((i) => toFacetedIssue(i, loadedTax.taxonomy)),
        approvals: [],
        shows: [],
        memories: memStore.listAllActive({ workspaceId: role.workspaceId }).map((m) => toFacetedMemory(m, loadedTax.taxonomy)),
      };
      const collected = {
        github: ghMirror.collectionStatus({ workspaceId: role.workspaceId }),
        memory: { at: Date.now(), ok: true, coverage: "complete" as const, placement: "portable" as const, itemCount: allLive.memories.length },
        radar: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI preview; live radar not queried", placement: "edge-only" as const, itemCount: 0 },
        approvals: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI preview; approvals not queried", placement: "edge-only" as const, itemCount: 0 },
        shows: { at: null, ok: false, coverage: "unavailable" as const, note: "offline CLI preview; shows not queried", placement: "portable" as const, itemCount: 0 },
      };
      const materializer = new RoleMaterializer({ store: matStore, taxonomy: loadedTax.taxonomy });
      const res = await materializer.materialize({ role, allLive, collected, force });
      if (json) {
        context.stdout(JSON.stringify({ published: false, preview: true, ran: res.ran, reason: res.reason, stage: res.stage }, null, 2));
        return;
      }
      context.stdout(
        `Role ${role.slug} (${role.scope}) [offline preview]: ran=${res.ran} reason=${res.reason} stateHash=${res.stage.provenance.stateHash}`,
      );
      if (res.stage.provenance.lastError) {
        throw new ScoutCliError(`routine failed: ${res.stage.provenance.lastError.message}`);
      }
      if (res.stage.materialized.data) {
        context.stdout(JSON.stringify(res.stage.materialized.data, null, 2));
      }
    } finally {
      ghMirror.close();
      memStore.close();
      matStore.close();
    }
    return;
  }

  throw new ScoutCliError(`Unknown scope subcommand "${sub}".\n\n${SCOPE_USAGE_LINES}`);
}
