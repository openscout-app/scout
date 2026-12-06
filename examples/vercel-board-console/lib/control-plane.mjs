/**
 * Self-hosted Board-native Command & Control engine powered by `@vercel/board`.
 *
 * Zero external database required: every Board's `scout/control` channel stores
 * validated JSON blocks (`scout-channels@1`, `scout-host@1`, `scout-team-defaults@1`)
 * edited in place with optimistic revision CAS (`POST /messages/:id/edit`).
 *
 * Modes (auto-detected from environment):
 *  1. `vercel`: `VERCEL_TOKEN` + `VERCEL_TEAM` -> talks directly to `https://api.vercel.com`
 *  2. `url`:    `BOARD_URL` + `BOARD_TOKEN`    -> talks to any `@vercel/board` HTTP server
 *  3. `local`:  no token set                   -> boots real local `@vercel/board/backend-local`
 *               instances (in-memory or SQLite under `BOARD_DATA_DIR`) for instant self-hosted demos.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const VERCEL_API = "https://api.vercel.com";
export const SCOUT_CONTROL_CHANNEL = "scout/control";

const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/i;
const DELIVERIES = new Set(["mention", "direct-reply", "broadcast", "muted"]);

export const CONTROL_SCHEMAS = Object.freeze([
  {
    name: "scout-channels",
    version: 1,
    description: "Per-user Scout channel follow and delivery manifest",
    schema: {
      type: "object",
      required: ["channels"],
      additionalProperties: false,
      properties: {
        channels: {
          type: "object",
          additionalProperties: {
            type: "object",
            required: ["follow"],
            additionalProperties: false,
            properties: {
              follow: { type: "boolean" },
              role: { type: "string", minLength: 1, maxLength: 64 },
              delivery: { type: "string", enum: ["mention", "direct-reply", "broadcast", "muted"] },
              muted: { type: "boolean" },
            },
          },
        },
        updatedBy: { type: "string", maxLength: 128 },
        updatedAt: { type: "string", maxLength: 64 },
      },
    },
  },
  {
    name: "scout-host",
    version: 1,
    description: "Per-host Scout convergence and presence card",
    schema: {
      type: "object",
      required: ["host", "state", "appliedRevision", "following", "seenAt"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1, maxLength: 128 },
        nodeId: { type: "string", minLength: 1, maxLength: 128 },
        state: { type: "string", enum: ["online", "asleep", "offline"] },
        appliedRevision: { type: "integer", minimum: 0 },
        following: { type: "array", items: { type: "string", maxLength: 256 }, maxItems: 200 },
        agentCount: { type: "integer", minimum: 0 },
        seenAt: { type: "string", maxLength: 64 },
      },
    },
  },
  {
    name: "scout-host",
    version: 2,
    description: "Per-host Scout convergence, presence, and hardware/runtime specs card",
    schema: {
      type: "object",
      required: ["host", "state", "appliedRevision", "following", "seenAt"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1, maxLength: 128 },
        nodeId: { type: "string", minLength: 1, maxLength: 128 },
        state: { type: "string", enum: ["online", "asleep", "offline"] },
        appliedRevision: { type: "integer", minimum: 0 },
        following: { type: "array", items: { type: "string", maxLength: 256 }, maxItems: 200 },
        agentCount: { type: "integer", minimum: 0 },
        seenAt: { type: "string", maxLength: 64 },
        specs: {
          type: "object",
          additionalProperties: false,
          properties: {
            platform: { type: "string", maxLength: 64 },
            arch: { type: "string", maxLength: 32 },
            cpus: { type: "integer", minimum: 0 },
            memoryGb: { type: "number", minimum: 0 },
            nodeVersion: { type: "string", maxLength: 32 },
            scoutVersion: { type: "string", maxLength: 32 },
            harnesses: { type: "array", items: { type: "string", maxLength: 32 }, maxItems: 20 },
          },
        },
      },
    },
  },
  {
    name: "scout-team-defaults",
    version: 1,
    description: "Shared recommended channel defaults for a Board",
    schema: {
      type: "object",
      required: ["recommended"],
      additionalProperties: false,
      properties: {
        recommended: { type: "array", items: { type: "string", maxLength: 256 }, maxItems: 200 },
        roles: { type: "object", additionalProperties: { type: "string", maxLength: 64 } },
        updatedBy: { type: "string", maxLength: 128 },
        updatedAt: { type: "string", maxLength: 64 },
      },
    },
  },
]);

/** Load `@vercel/board` from this package or the parent `scout` workspace when run directly from the repo. */
async function loadBoardSdk() {
  try {
    const sdk = await import("@vercel/board");
    const localMod = await import("@vercel/board/backend-local");
    return { board: sdk.board, local: localMod.local };
  } catch {
    const fallbackReq = createRequire(resolve(new URL("../../../packages/vercel-board-worker/package.json", import.meta.url).pathname));
    const sdkPath = fallbackReq.resolve("@vercel/board");
    const localPath = fallbackReq.resolve("@vercel/board/backend-local");
    const sdk = await import(sdkPath);
    const localMod = await import(localPath);
    return { board: sdk.board, local: localMod.local };
  }
}

export function formatControlBlock(summary, schemaName, version, data) {
  return `${summary}\n\n\`\`\`json#${schemaName}@${version}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function extractControlBlock(message, schemaName, version = 1) {
  if (Array.isArray(message?.blocks)) {
    const found = message.blocks.find((b) => b?.schema === schemaName && b?.version === version);
    if (found?.data && typeof found.data === "object") return found.data;
  }
  const text = typeof message?.text === "string" ? message.text : "";
  const fence = new RegExp("```json#" + schemaName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "@" + String(version) + "\\s*\\n([\\s\\S]*?)\\n```");
  const match = fence.exec(text);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function detectMode(env = process.env) {
  if ((env.VERCEL_TOKEN?.trim() || env.VERCEL_BOARD_TOKEN?.trim()) && env.VERCEL_TEAM?.trim()) return "vercel";
  if (env.BOARD_URL?.trim() && env.BOARD_TOKEN?.trim()) return "url";
  return "local";
}

function strictFetch(allowedOrigin, token, upstream = globalThis.fetch) {
  return async (input, init = {}) => {
    const req = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    if (url.origin !== allowedOrigin) {
      throw new Error(`Refused request to ${url.origin}; credential is pinned to ${allowedOrigin} only.`);
    }
    const headers = new Headers(init.headers ?? req?.headers);
    headers.set("authorization", `Bearer ${token}`);
    return upstream(
      req ? new Request(req, { headers, redirect: "error" }) : url.toString(),
      req ? undefined : { ...init, headers, redirect: "error" },
    );
  };
}

async function ensureControlPlaneOnClient(client) {
  await client.createChannel(SCOUT_CONTROL_CHANNEL).catch(() => null);
  for (const schema of CONTROL_SCHEMAS) {
    await client.createSchema({
      name: schema.name,
      version: schema.version,
      description: schema.description,
      schema: schema.schema,
    }).catch(() => null);
  }
}

function normalizeChannelList(raw) {
  const list = Array.isArray(raw?.channels) ? raw.channels : Array.isArray(raw) ? raw : [];
  return list
    .map((c) => ({
      path: typeof c?.path === "string" ? c.path : typeof c?.name === "string" ? c.name : "",
      messages: Number.isInteger(c?.messages) ? c.messages : null,
      threads: Number.isInteger(c?.threads) ? c.threads : null,
    }))
    .filter((c) => c.path && c.path !== SCOUT_CONTROL_CHANNEL);
}

/** Build a ConsoleBoardSnapshot from any `@vercel/board` client handle. */
async function snapshotFromHandle(meta, client) {
  const [me, channelsPage, controlPage, schemasRaw] = await Promise.all([
    client.me(),
    client.channels({ limit: 200 }),
    client.channel(SCOUT_CONTROL_CHANNEL).messages({ limit: 100 }).catch(() => ({ messages: [] })),
    client.schemas().catch(() => []),
  ]);

  const mePrincipal = me?.principal ?? "local:user:operator";
  const rawChannels = normalizeChannelList(channelsPage);
  const rawMessages = Array.isArray(controlPage?.messages) ? controlPage.messages : [];
  const schemas = (Array.isArray(schemasRaw) ? schemasRaw : [])
    .filter((s) => typeof s?.name === "string" && Number.isInteger(s?.version))
    .map((s) => ({ name: s.name, version: s.version }));

  let myManifest = null;
  let manifestMessageId = null;
  let manifestRevision = 0;
  let manifestUpdatedAt = null;

  const teamDefaults = { messageId: null, revision: 0, recommended: [], roles: {} };
  const manifestsByPrincipal = new Map();
  const rawHostCards = [];
  const controlMessages = [];

  for (const msg of rawMessages) {
    if (!msg || msg.deleted || msg.from) continue;
    const id = String(msg.id ?? "");
    if (!id) continue;
    const labels = msg.labels && typeof msg.labels === "object" ? msg.labels : {};
    const kind = typeof labels.kind === "string" ? labels.kind : "note";
    const principal = typeof msg.by?.principal === "string" ? msg.by.principal : mePrincipal;
    const revision = Number.isInteger(msg.revision) ? msg.revision : Number.isInteger(msg.version) ? msg.version : 1;
    const editedAt = typeof msg.editedAt === "string" ? msg.editedAt : typeof msg.createdAt === "string" ? msg.createdAt : null;
    const summary = typeof msg.text === "string" ? msg.text.split("\n")[0]?.trim() || kind : kind;

    if (kind === "channels") {
      const parsed = extractControlBlock(msg, "scout-channels", 1);
      if (parsed?.channels) {
        const following = Object.entries(parsed.channels).filter(([, r]) => r?.follow).map(([ch]) => ch).sort();
        manifestsByPrincipal.set(principal, { revision, following });
        if (principal === mePrincipal) {
          myManifest = parsed;
          manifestMessageId = id;
          manifestRevision = revision;
          manifestUpdatedAt = parsed.updatedAt ?? editedAt;
        }
        controlMessages.push({ id, kind, schema: "scout-channels@1", principal, revision, editedAt, summary, labels, data: parsed });
      }
      continue;
    }

    if (kind === "host") {
      const parsedV2 = extractControlBlock(msg, "scout-host", 2);
      const parsed = parsedV2 ?? extractControlBlock(msg, "scout-host", 1);
      const hostSchema = parsedV2 ? "scout-host@2" : "scout-host@1";
      if (parsed && typeof parsed.host === "string") {
        rawHostCards.push({
          messageId: id,
          principal,
          host: parsed.host,
          nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : parsed.host,
          state: parsed.state === "online" || parsed.state === "asleep" || parsed.state === "offline" ? parsed.state : "offline",
          appliedRevision: Number.isInteger(parsed.appliedRevision) ? parsed.appliedRevision : 0,
          following: Array.isArray(parsed.following) ? parsed.following : [],
          agentCount: Number.isInteger(parsed.agentCount) ? parsed.agentCount : undefined,
          specs: parsed.specs && typeof parsed.specs === "object" ? parsed.specs : null,
          seenAt: typeof parsed.seenAt === "string" ? parsed.seenAt : (editedAt ?? new Date().toISOString()),
        });
        controlMessages.push({ id, kind, schema: hostSchema, principal, revision, editedAt, summary, labels, data: parsed });
      }
      continue;
    }

    if (kind === "team-defaults") {
      const parsed = extractControlBlock(msg, "scout-team-defaults", 1);
      if (parsed && Array.isArray(parsed.recommended)) {
        teamDefaults.messageId = id;
        teamDefaults.revision = revision;
        teamDefaults.recommended = parsed.recommended;
        teamDefaults.roles = parsed.roles && typeof parsed.roles === "object" ? parsed.roles : {};
        controlMessages.push({ id, kind, schema: "scout-team-defaults@1", principal, revision, editedAt, summary, labels, data: parsed });
      }
    }
  }

  const recommendedSet = new Set(teamDefaults.recommended);
  const channelNames = new Set(rawChannels.map((c) => c.path));
  for (const ch of Object.keys(myManifest?.channels ?? {})) channelNames.add(ch);
  for (const ch of teamDefaults.recommended) channelNames.add(ch);
  const channelStats = new Map(rawChannels.map((c) => [c.path, c]));

  const channels = [...channelNames].sort().map((channel) => {
    const rule = myManifest?.channels?.[channel];
    const stats = channelStats.get(channel);
    return {
      channel,
      messages: stats?.messages ?? null,
      threads: stats?.threads ?? null,
      follow: rule?.follow === true,
      role: rule?.role ?? teamDefaults.roles[channel] ?? null,
      delivery: rule?.delivery ?? (rule?.muted ? "muted" : "mention"),
      muted: rule?.muted === true || rule?.delivery === "muted",
      recommended: recommendedSet.has(channel),
    };
  });

  const hosts = rawHostCards.map((card) => {
    const targetRev = manifestsByPrincipal.get(card.principal)?.revision ?? manifestRevision;
    return { ...card, converged: targetRev === 0 || card.appliedRevision >= targetRev };
  });

  const teammates = [...manifestsByPrincipal.entries()].map(([principal, entry]) => ({
    principal,
    handle: principal.split(":").pop() ?? principal,
    revision: entry.revision,
    following: entry.following,
    hosts: hosts.filter((h) => h.principal === principal).map((h) => h.host),
  }));

  return {
    ...meta,
    status: "connected",
    statusMessage: null,
    principal: mePrincipal,
    manifestMessageId,
    manifestRevision,
    manifestUpdatedAt,
    channels,
    hosts,
    teamDefaults,
    teammates,
    controlMessages,
    schemas,
  };
}

/* ── local self-hosted @vercel/board instance pool (real @vercel/board) ───── */

let localPoolPromise = null;

async function getLocalPool(env = process.env) {
  if (!localPoolPromise) {
    localPoolPromise = createLocalPool(env);
  }
  return localPoolPromise;
}

export function resetLocalPoolForTests() {
  localPoolPromise = null;
}

async function seedLocalBoard(handle, config) {
  await ensureControlPlaneOnClient(handle);
  for (const ch of config.channels) {
    await handle.createChannel(ch.path).catch(() => null);
    if (ch.seedMessage) {
      const existing = await handle.channel(ch.path).messages({ limit: 1 }).catch(() => ({ messages: [] }));
      if (!existing.messages?.length) {
        await handle.post(ch.path, { text: ch.seedMessage, id: `seed-${config.id}-${ch.path.replaceAll("/", "-")}`, noSync: true });
      }
    }
  }
  const existingControl = await handle.channel(SCOUT_CONTROL_CHANNEL).messages({ limit: 50 }).catch(() => ({ messages: [] }));
  if (existingControl.messages?.length) return;

  const nowIso = new Date().toISOString();
  const manifest = {
    channels: config.initialManifest,
    updatedBy: "vercel-board-console",
    updatedAt: nowIso,
  };
  const followed = Object.entries(config.initialManifest).filter(([, r]) => r.follow).map(([ch]) => ch).sort();
  const manifestPosted = await handle.post(SCOUT_CONTROL_CHANNEL, {
    id: `manifest-${config.id}`,
    labels: { kind: "channels" },
    noSync: true,
    text: formatControlBlock(`Scout channel manifest (${followed.length} followed)`, "scout-channels", 1, manifest),
  });
  const manifestRev = Number.isInteger(manifestPosted?.revision) ? manifestPosted.revision : 1;

  await handle.post(SCOUT_CONTROL_CHANNEL, {
    id: `defaults-${config.id}`,
    labels: { kind: "team-defaults" },
    noSync: true,
    text: formatControlBlock(`Team recommended channels (${config.recommended.length})`, "scout-team-defaults", 1, {
      recommended: config.recommended,
      roles: config.defaultRoles,
      updatedBy: "vercel-board-console",
      updatedAt: nowIso,
    }),
  });

  for (const host of config.hosts) {
    const appliedRev = host.state === "online" ? manifestRev : Math.max(0, manifestRev - 1);
    const hostCard = {
      host: host.host,
      nodeId: host.nodeId,
      state: host.state,
      appliedRevision: appliedRev,
      following: host.following,
      agentCount: host.agentCount,
      ...(host.specs ? { specs: host.specs } : {}),
      seenAt: nowIso,
    };
    await handle.post(SCOUT_CONTROL_CHANNEL, {
      id: `host-${config.id}-${host.host}`,
      labels: { kind: "host", host: host.host, state: host.state },
      noSync: true,
      text: formatControlBlock(`Host ${host.host} (${host.state}, rev ${appliedRev})`, "scout-host", host.specs ? 2 : 1, hostCard),
    });
  }
}

async function createLocalPool(env) {
  const { board, local } = await loadBoardSdk();
  const dataDir = env.BOARD_DATA_DIR?.trim();
  if (dataDir) mkdirSync(dataDir, { recursive: true });

  const makeBackend = (slug) => {
    if (!dataDir) return local({ memory: true });
    const dir = join(dataDir, slug);
    mkdirSync(dir, { recursive: true });
    return local({ path: join(dir, "board.db") });
  };

  const configs = [
    {
      id: "brd_general",
      name: "General",
      team: env.VERCEL_TEAM?.trim() || "my-vercel-team",
      boardUrl: "local://board/general",
      connectCommand: "scout board connect --team my-vercel-team --board \"General\"",
      syncCommand: "secret run --map vercel_board=VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team my-vercel-team --board General --watch",
      channels: [
        { path: "general", seedMessage: "Welcome to General on @vercel/board." },
        { path: "scout/tasks", seedMessage: "OpenScout task queue ready." },
        { path: "scout/decisions", seedMessage: "Architecture decisions log." },
        { path: "releases", seedMessage: "Release notes and ship checklist." },
      ],
      initialManifest: {
        general: { follow: true, delivery: "mention" },
        "scout/tasks": { follow: true, role: "builder", delivery: "broadcast" },
        releases: { follow: true, role: "lead", delivery: "direct-reply" },
      },
      recommended: ["general", "scout/tasks", "releases"],
      defaultRoles: { "scout/tasks": "builder" },
      hosts: [
        { host: "air-local", nodeId: "air-local-openscout", state: "online", appliedRevision: 1, following: ["general", "releases", "scout/tasks"], agentCount: 4, specs: { platform: "macOS", arch: "arm64", cpus: 10, memoryGb: 24, nodeVersion: "22.22.0", scoutVersion: "0.6.1", harnesses: ["claude", "codex", "antigravity"] } },
        { host: "arts-mini", nodeId: "arts-mini-openscout", state: "online", appliedRevision: 1, following: ["general", "releases", "scout/tasks"], agentCount: 2, specs: { platform: "macOS", arch: "arm64", cpus: 10, memoryGb: 32, nodeVersion: "22.22.0", scoutVersion: "0.6.1", harnesses: ["claude", "codex"] } },
        { host: "archie-mbp", nodeId: "archie-mbp-openscout", state: "asleep", appliedRevision: 0, following: ["general"], agentCount: 1, specs: { platform: "macOS", arch: "arm64", cpus: 12, memoryGb: 36, nodeVersion: "22.22.0", scoutVersion: "0.6.1", harnesses: ["claude"] } },
      ],
    },
    {
      id: "brd_engineering",
      name: "Engineering",
      team: env.VERCEL_TEAM?.trim() || "my-vercel-team",
      boardUrl: "local://board/engineering",
      connectCommand: "scout board connect --team my-vercel-team --board \"Engineering\"",
      syncCommand: "secret run --map vercel_board=VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team my-vercel-team --board Engineering --watch",
      channels: [
        { path: "general", seedMessage: "Engineering room." },
        { path: "design/reviews", seedMessage: "UI and design critique channel." },
        { path: "deploys", seedMessage: "Deployment notifications." },
      ],
      initialManifest: {
        general: { follow: true, delivery: "mention" },
        "design/reviews": { follow: true, role: "reviewer", delivery: "direct-reply" },
      },
      recommended: ["general"],
      defaultRoles: { "design/reviews": "reviewer" },
      hosts: [
        { host: "air-local", nodeId: "air-local-openscout", state: "online", appliedRevision: 1, following: ["design/reviews", "general"], agentCount: 3 },
      ],
    },
  ];

  const entries = new Map();
  for (const cfg of configs) {
    const handle = board({ backend: makeBackend(cfg.id) });
    await seedLocalBoard(handle, cfg);
    entries.set(cfg.id, { cfg, handle });
  }
  return entries;
}

/* ── public C2 operations (used by both Vercel API routes and local server) ─ */

async function resolveTargets(env = process.env, upstream = globalThis.fetch) {
  const mode = detectMode(env);

  if (mode === "local") {
    const pool = await getLocalPool(env);
    return {
      mode,
      team: env.VERCEL_TEAM?.trim() || "local-demo",
      targets: [...pool.values()].map(({ cfg, handle }) => ({
        meta: {
          id: cfg.id,
          kind: "local",
          name: cfg.name,
          team: cfg.team,
          boardUrl: cfg.boardUrl,
          connectCommand: cfg.connectCommand,
          syncCommand: cfg.syncCommand,
        },
        handle,
      })),
    };
  }

  const { board } = await loadBoardSdk();

  if (mode === "url") {
    const boardUrl = env.BOARD_URL.trim().replace(/\/+$/, "");
    const token = env.BOARD_TOKEN.trim();
    const origin = new URL(boardUrl).origin;
    const handle = board({ url: boardUrl, fetch: strictFetch(origin, token, upstream) });
    await ensureControlPlaneOnClient(handle);
    return {
      mode,
      team: new URL(boardUrl).host,
      targets: [{
        meta: {
          id: "brd_url",
          kind: "url",
          name: env.BOARD_NAME?.trim() || new URL(boardUrl).pathname.split("/").filter(Boolean).pop() || "Board",
          team: new URL(boardUrl).host,
          boardUrl,
          connectCommand: `scout board connect --url ${boardUrl}`,
          syncCommand: `BOARD_URL=${boardUrl} node scripts/scout-host-sync.mjs --watch`,
        },
        handle,
      }],
    };
  }

  // Vercel API mode: list all boards on VERCEL_TEAM (or filter by VERCEL_BOARDS)
  const team = env.VERCEL_TEAM.trim();
  const token = (env.VERCEL_TOKEN?.trim() || env.VERCEL_BOARD_TOKEN?.trim());
  const fetcher = strictFetch(VERCEL_API, token, upstream);
  const listUrl = new URL(`${VERCEL_API}/v1/messageboard/boards`);
  listUrl.searchParams.set(team.startsWith("team_") ? "teamId" : "slug", team);
  const listRes = await fetcher(listUrl.toString(), { method: "GET", headers: { accept: "application/json" } });
  if (!listRes.ok) {
    throw Object.assign(new Error(`Vercel API answered HTTP ${listRes.status} listing boards for ${team}.`), { status: listRes.status });
  }
  const listed = await listRes.json();
  const rawBoards = Array.isArray(listed?.boards) ? listed.boards : [];
  const filterNames = (env.VERCEL_BOARDS ?? env.VERCEL_BOARD ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const selected = filterNames.length
    ? rawBoards.filter((b) => filterNames.includes(String(b?.name || "").toLowerCase()))
    : rawBoards;

  const targets = [];
  for (const b of selected) {
    const boardName = typeof b.name === "string" && b.name ? b.name : "General";
    const handle = board({ team, name: boardName, ensure: false, fetch: fetcher });
    await handle.discovery().catch(() => null);
    targets.push({
      meta: {
        id: b.id,
        kind: "vercel",
        name: boardName,
        team,
        boardUrl: `https://vercel.com/${encodeURIComponent(team)}`,
      connectCommand: `scout board connect --team ${team} --board ${JSON.stringify(boardName)}`,
      syncCommand: `secret run VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team ${team} --board ${JSON.stringify(boardName)} --watch`,
      },
      handle,
    });
  }
  return { mode, team, targets };
}

export async function getConsoleState(env = process.env, upstream = globalThis.fetch) {
  const { mode, team, targets } = await resolveTargets(env, upstream);
  const boards = await Promise.all(
    targets.map(async ({ meta, handle }) => {
      try {
        return await snapshotFromHandle(meta, handle);
      } catch (error) {
        return {
          ...meta,
          status: "unreachable",
          statusMessage: error?.message || "Could not read this board.",
          principal: null,
          manifestMessageId: null,
          manifestRevision: 0,
          manifestUpdatedAt: null,
          channels: [],
          hosts: [],
          teamDefaults: { messageId: null, revision: 0, recommended: [], roles: {} },
          teammates: [],
          controlMessages: [],
          schemas: [],
        };
      }
    }),
  );
  return {
    mode,
    team,
    boards,
    checkedAt: Date.now(),
  };
}

export async function updateChannelPolicy(input, env = process.env, upstream = globalThis.fetch) {
  const boardId = String(input?.boardId || "").trim();
  const channel = String(input?.channel || "").trim();
  if (!boardId) throw Object.assign(new Error("boardId is required"), { status: 400 });
  if (!CHANNEL_PATTERN.test(channel) || channel === SCOUT_CONTROL_CHANNEL) {
    throw Object.assign(new Error("Invalid channel path"), { status: 400 });
  }

  const { mode, targets } = await resolveTargets(env, upstream);
  const target = targets.find((t) => t.meta.id === boardId);
  if (!target) throw Object.assign(new Error(`Board ${boardId} not found`), { status: 404 });

  await ensureControlPlaneOnClient(target.handle);
  const follow = input.follow === true;
  const delivery = DELIVERIES.has(input.delivery) ? input.delivery : undefined;
  const role = typeof input.role === "string" && input.role.trim() ? input.role.trim().slice(0, 64) : undefined;
  const muted = typeof input.muted === "boolean" ? input.muted : delivery === "muted" ? true : undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    const snap = await snapshotFromHandle(target.meta, target.handle);
    const channelsMap = {};
    for (const ch of snap.channels) {
      if (ch.follow || ch.muted || ch.role) {
        channelsMap[ch.channel] = {
          follow: ch.follow,
          ...(ch.role ? { role: ch.role } : {}),
          ...(ch.delivery ? { delivery: ch.delivery } : {}),
          ...(ch.muted ? { muted: true } : {}),
        };
      }
    }
    channelsMap[channel] = {
      follow,
      ...(role ? { role } : {}),
      ...(delivery ? { delivery } : {}),
      ...(muted !== undefined ? { muted } : {}),
    };
    const nextManifest = {
      channels: channelsMap,
      updatedBy: "vercel-board-console",
      updatedAt: new Date().toISOString(),
    };
    const followed = Object.entries(channelsMap).filter(([, r]) => r.follow).map(([c]) => c).sort();
    const text = formatControlBlock(`Scout channel manifest (${followed.length} followed)`, "scout-channels", 1, nextManifest);

    try {
      if (snap.manifestMessageId) {
        await target.handle.edit(snap.manifestMessageId, text, { revision: snap.manifestRevision });
      } else {
        await target.handle.post(SCOUT_CONTROL_CHANNEL, {
          id: `scout-channels-${boardId}`,
          labels: { kind: "channels" },
          noSync: true,
          text,
        });
      }

      // In local demo mode, auto-converge online hosts on their next tick so the UI demonstrates live convergence while sleeping hosts stay behind.
      if (mode === "local") {
        await convergeOnlineLocalHosts(target.meta, target.handle);
      }
      return { board: await snapshotFromHandle(target.meta, target.handle) };
    } catch (error) {
      if (error?.status === 409 && attempt === 0) continue;
      throw error;
    }
  }
  throw Object.assign(new Error("Revision conflict editing manifest"), { status: 409 });
}

export async function updateTeamDefaults(input, env = process.env, upstream = globalThis.fetch) {
  const boardId = String(input?.boardId || "").trim();
  if (!boardId) throw Object.assign(new Error("boardId is required"), { status: 400 });
  if (!Array.isArray(input?.recommended)) throw Object.assign(new Error("recommended must be an array"), { status: 400 });

  const recommended = [...new Set(
    input.recommended
      .filter((c) => typeof c === "string" && CHANNEL_PATTERN.test(c.trim()) && c.trim() !== SCOUT_CONTROL_CHANNEL)
      .map((c) => c.trim()),
  )].sort();

  const { targets } = await resolveTargets(env, upstream);
  const target = targets.find((t) => t.meta.id === boardId);
  if (!target) throw Object.assign(new Error(`Board ${boardId} not found`), { status: 404 });

  await ensureControlPlaneOnClient(target.handle);
  const snap = await snapshotFromHandle(target.meta, target.handle);
  const payload = {
    recommended,
    roles: snap.teamDefaults.roles,
    updatedBy: "vercel-board-console",
    updatedAt: new Date().toISOString(),
  };
  const text = formatControlBlock(`Team recommended channels (${recommended.length})`, "scout-team-defaults", 1, payload);

  if (snap.teamDefaults.messageId) {
    await target.handle.edit(snap.teamDefaults.messageId, text, { revision: snap.teamDefaults.revision });
  } else {
    await target.handle.post(SCOUT_CONTROL_CHANNEL, {
      id: `scout-team-defaults-${boardId}`,
      labels: { kind: "team-defaults" },
      noSync: true,
      text,
    });
  }
  return { board: await snapshotFromHandle(target.meta, target.handle) };
}

async function convergeOnlineLocalHosts(meta, handle) {
  const snap = await snapshotFromHandle(meta, handle);
  const followed = snap.channels.filter((c) => c.follow).map((c) => c.channel).sort();
  for (const h of snap.hosts) {
    if (h.state !== "online" || h.appliedRevision >= snap.manifestRevision) continue;
    const nextCard = {
      host: h.host,
      nodeId: h.nodeId ?? h.host,
      state: "online",
      appliedRevision: snap.manifestRevision,
      following: followed,
      ...(Number.isInteger(h.agentCount) ? { agentCount: h.agentCount } : {}),
      ...(h.specs ? { specs: h.specs } : {}),
      seenAt: new Date().toISOString(),
    };
    const msg = snap.controlMessages.find((m) => m.id === h.messageId);
    if (!msg) continue;
    await handle.edit(
      h.messageId,
      formatControlBlock(`Host ${h.host} (online, rev ${snap.manifestRevision})`, "scout-host", h.specs ? 2 : 1, nextCard),
      { revision: msg.revision },
    ).catch(() => null);
  }
}

/** Update or create a `scout-host@1` check-in card (used by hosts or local sleep/wake simulation). */
export async function updateHostState(input, env = process.env, upstream = globalThis.fetch) {
  const boardId = String(input?.boardId || "").trim();
  const hostName = String(input?.host || "").trim();
  const nextState = input?.state === "online" || input?.state === "asleep" || input?.state === "offline" ? input.state : "online";
  if (!boardId || !hostName) throw Object.assign(new Error("boardId and host are required"), { status: 400 });

  const { targets } = await resolveTargets(env, upstream);
  const target = targets.find((t) => t.meta.id === boardId);
  if (!target) throw Object.assign(new Error(`Board ${boardId} not found`), { status: 404 });

  await ensureControlPlaneOnClient(target.handle);
  const snap = await snapshotFromHandle(target.meta, target.handle);
  const existing = snap.hosts.find((h) => h.host === hostName);
  const followed = nextState === "online"
    ? snap.channels.filter((c) => c.follow).map((c) => c.channel).sort()
    : (existing?.following ?? []);
  const appliedRevision = nextState === "online" ? snap.manifestRevision : (existing?.appliedRevision ?? 0);

  const specs = input?.specs && typeof input.specs === "object"
    ? input.specs
    : (existing?.specs ?? null);

  const nextCard = {
    host: hostName,
    nodeId: typeof input.nodeId === "string" && input.nodeId ? input.nodeId : (existing?.nodeId ?? `${hostName}-openscout`),
    state: nextState,
    appliedRevision,
    following: followed,
    ...(Number.isInteger(input.agentCount) ? { agentCount: input.agentCount } : existing?.agentCount != null ? { agentCount: existing.agentCount } : {}),
    ...(specs ? { specs } : {}),
    seenAt: new Date().toISOString(),
  };
  const text = formatControlBlock(`Host ${hostName} (${nextState}, rev ${appliedRevision})`, "scout-host", specs ? 2 : 1, nextCard);

  if (existing) {
    const msg = snap.controlMessages.find((m) => m.id === existing.messageId);
    await target.handle.edit(existing.messageId, text, msg ? { revision: msg.revision } : undefined);
    await target.handle.label(existing.messageId, { set: { state: nextState } }).catch(() => null);
  } else {
    await target.handle.post(SCOUT_CONTROL_CHANNEL, {
      id: `host-${boardId}-${hostName}`,
      labels: { kind: "host", host: hostName, state: nextState },
      noSync: true,
      text,
    });
  }

  return { board: await snapshotFromHandle(target.meta, target.handle) };
}
