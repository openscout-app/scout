import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import {
  SCOUT_ARTIFACTS_APP_HTML,
  SCOUT_FLIGHT_TAIL_APP_HTML,
  SCOUT_SHOW_PREVIEW_APP_HTML,
} from "./apps/generated-apps.ts";

export const SCOUT_MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const SCOUT_FLIGHT_TAIL_APP_URI = "ui://scout/flight-tail.html";
export const SCOUT_ARTIFACTS_APP_URI = "ui://scout/artifacts.html";
export const SCOUT_SHOW_PREVIEW_APP_URI = "ui://scout/show-preview.html";

export const DEFAULT_SCOUT_MCP_APP_FRAME_DOMAINS = [
  "http://127.0.0.1:43120",
  "http://localhost:43120",
  "http://127.0.0.1:43110",
  "https://127.0.0.1:43110",
  "http://localhost:43110",
  "https://localhost:43110",
  "https://openscout.app",
] as const;

export function resolveScoutMcpAppFrameDomains(extra?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of [...DEFAULT_SCOUT_MCP_APP_FRAME_DOMAINS, ...(extra ?? [])]) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (seen.has(parsed.origin)) continue;
      seen.add(parsed.origin);
      out.push(parsed.origin);
    } catch {
      // Ignore malformed origin hints.
    }
  }
  return out;
}

/**
 * Standard SEP-1865 MCP Apps metadata for inline flight tail rendering.
 * Non-UI MCP hosts ignore `_meta` cleanly; MCP Apps hosts render the live card inline.
 */
export const SCOUT_FLIGHT_TAIL_TOOL_META: Record<string, unknown> = {
  ui: { resourceUri: SCOUT_FLIGHT_TAIL_APP_URI },
};

/**
 * Standard SEP-1865 MCP Apps metadata for inline `scout show` preview cards.
 */
export const SCOUT_SHOW_PREVIEW_TOOL_META: Record<string, unknown> = {
  ui: { resourceUri: SCOUT_SHOW_PREVIEW_APP_URI },
};

/**
 * Standard SEP-1865 MCP Apps metadata + progressive Antigravity `aux_pane` & `global`
 * entrypoints so the Scout Artifacts & Flights panel works across all ADEs.
 */
export const SCOUT_ARTIFACTS_TOOL_META: Record<string, unknown> = {
  ui: { resourceUri: SCOUT_ARTIFACTS_APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Scout" },
      { type: "global", title: "Scout" },
    ],
  },
};

export const SCOUT_APP_ONLY_TOOL_META: Record<string, unknown> = {
  ui: { visibility: ["app"] },
};

export type ScoutLifecyclePhase =
  | "queued"
  | "waking"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface ScoutMcpAppFlightSummary {
  id: string;
  invocationId?: string | null;
  workId?: string | null;
  requesterId?: string | null;
  targetAgentId?: string | null;
  sessionId?: string | null;
  harness?: string | null;
  state: string;
  summary?: string | null;
  output?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  lastActivityAt?: number | null;
  followUrl?: string | null;
}

export interface ScoutMcpAppTailEvent {
  ts?: number;
  kind?: string;
  source?: string;
  summary?: string;
  title?: string;
  tool?: string;
}

export interface ScoutMcpAppShowSummary {
  id: string;
  title?: string;
  caption?: string;
  url?: string;
  paths?: string[];
  questions?: string[];
  audience?: string;
  createdAt?: number;
  author?: string;
}

export interface ScoutMcpAppCancelResult {
  ok: boolean;
  state?: string;
  code?: string;
  detail?: string;
}

export interface ScoutArtifactPreviewResult {
  ok: boolean;
  path: string;
  name: string;
  ext: string;
  kind: "image" | "text" | "binary" | "error";
  mime: string;
  size: number;
  truncated?: boolean;
  lineCount?: number;
  content?: string;
  dataUri?: string;
  error?: string;
}

export interface ScoutMcpAppsDependencies {
  getFlight: (flightId: string) => Promise<ScoutMcpAppFlightSummary | null>;
  readFlightTail: (input: { sessionId?: string | null; flightId: string; limit: number }) => Promise<ScoutMcpAppTailEvent[]>;
  listRecentFlights: (limit: number) => Promise<ScoutMcpAppFlightSummary[]>;
  listShows: (limit: number) => Promise<ScoutMcpAppShowSummary[]>;
  cancelFlight?: (flightId: string) => Promise<ScoutMcpAppCancelResult>;
  frameDomains?: readonly string[];
}

const ABS_FILE_PATH_RE = /(?:^|[\s(`"'])((?:\/Users\/|\/home\/|\/workspace\/|\/tmp\/|\/private\/tmp\/|\/var\/folders\/)[^\s)`"',;:<>]*\/[^/\s.`"',;:<>]+\.[a-zA-Z0-9]{1,10})(?=$|[\s)`"',;:<>])/g;
const SECRET_PATH_RE = /\/\.ssh\b|\/\.aws\b|\/\.gnupg\b|\/\.kube\b|\/\.npmrc\b|\.env(?:\.|$)|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$|keychain|secret|credentials|token/i;

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const TEXT_MIMES: Record<string, string> = {
  ".md": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/css",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
  ".toml": "text/plain",
  ".sh": "text/x-shellscript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".swift": "text/x-swift",
  ".go": "text/x-go",
  ".sql": "text/x-sql",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
  ".log": "text/plain",
  ".xml": "application/xml",
  ".vtt": "text/vtt",
};

const BINARY_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
};

export function isSafePreviewPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/")) return false;
  if (trimmed.includes("\0") || trimmed.includes("..")) return false;
  if (SECRET_PATH_RE.test(trimmed)) return false;
  return true;
}

/** Extract safe workspace/output absolute file paths from flight text (skipping obvious secrets). */
export function extractSafeFilePaths(text?: string | null): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(ABS_FILE_PATH_RE)) {
    const raw = match[1]?.trim();
    if (!raw || seen.has(raw)) continue;
    if (!isSafePreviewPath(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= 12) break;
  }
  return out;
}

export function deriveFlightLifecycle(
  flight: Pick<ScoutMcpAppFlightSummary, "state" | "targetAgentId" | "harness" | "startedAt" | "completedAt"> | null,
  events?: ScoutMcpAppTailEvent[],
): {
  phase: ScoutLifecyclePhase;
  terminal: boolean;
  canCancel: boolean;
  host: string | null;
  harness: string | null;
  durationMs: number | null;
} {
  const raw = (flight?.state ?? "queued").toLowerCase();
  let phase: ScoutLifecyclePhase = "queued";
  if (raw === "completed" || raw === "done") phase = "completed";
  else if (raw === "failed" || raw === "error" || raw === "timed_out") phase = "failed";
  else if (raw === "cancelled" || raw === "canceled") phase = "cancelled";
  else if (raw === "waiting" || raw === "blocked" || raw === "pending_review") phase = "waiting";
  else if (raw === "running" || raw === "active" || raw === "in_progress") phase = "running";
  else if (raw === "waking" || raw === "starting" || raw === "dispatching") phase = "waking";
  else phase = "queued";

  const terminal = phase === "completed" || phase === "failed" || phase === "cancelled";
  const canCancel = phase === "queued" || phase === "waking";

  const target = flight?.targetAgentId ?? "";
  const dotIdx = target.indexOf(".");
  const host = dotIdx > 0 ? target.slice(dotIdx + 1) : null;

  let harness = flight?.harness ?? null;
  if (!harness && events?.length) {
    const src = events.find((e) => typeof e.source === "string" && e.source.trim())?.source;
    if (src) harness = src;
  }

  const startedAt = flight?.startedAt ?? null;
  const completedAt = flight?.completedAt ?? null;
  const durationMs = startedAt ? Math.max(0, (completedAt ?? Date.now()) - startedAt) : null;

  return { phase, terminal, canCancel, host, harness, durationMs };
}

/** Read a safe in-panel preview of a local workspace/show file for MCP Apps. */
export function readSafeArtifactPreview(filePath: string, maxBytes = 24_000): ScoutArtifactPreviewResult {
  const trimmed = filePath.trim();
  const name = basename(trimmed) || trimmed;
  const ext = extname(trimmed).toLowerCase();
  if (!isSafePreviewPath(trimmed)) {
    return {
      ok: false,
      path: trimmed,
      name,
      ext,
      kind: "error",
      mime: "text/plain",
      size: 0,
      error: "Blocked path (must be a safe absolute path without credentials or secrets).",
    };
  }

  let st;
  try {
    st = statSync(trimmed);
  } catch {
    return {
      ok: false,
      path: trimmed,
      name,
      ext,
      kind: "error",
      mime: "text/plain",
      size: 0,
      error: "File not found on this machine.",
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      path: trimmed,
      name,
      ext,
      kind: "error",
      mime: "text/plain",
      size: 0,
      error: "Path is not a regular file.",
    };
  }

  const size = st.size;
  if (IMAGE_MIMES[ext]) {
    const mime = IMAGE_MIMES[ext];
    const imageCap = 512 * 1024;
    if (size > imageCap) {
      return {
        ok: true,
        path: trimmed,
        name,
        ext,
        kind: "binary",
        mime,
        size,
        truncated: true,
      };
    }
    const buf = readFileSync(trimmed);
    return {
      ok: true,
      path: trimmed,
      name,
      ext,
      kind: "image",
      mime,
      size,
      dataUri: `data:${mime};base64,${buf.toString("base64")}`,
    };
  }

  if (TEXT_MIMES[ext] || (size > 0 && size <= 8192 && !BINARY_MIMES[ext])) {
    const cap = Math.max(512, Math.min(maxBytes, 48_000));
    const buf = readFileSync(trimmed);
    const slice = buf.length > cap ? buf.subarray(0, cap) : buf;
    // Detect binary NUL bytes before returning as text
    if (slice.includes(0)) {
      return {
        ok: true,
        path: trimmed,
        name,
        ext,
        kind: "binary",
        mime: BINARY_MIMES[ext] ?? "application/octet-stream",
        size,
      };
    }
    const content = slice.toString("utf8");
    return {
      ok: true,
      path: trimmed,
      name,
      ext,
      kind: "text",
      mime: TEXT_MIMES[ext] ?? "text/plain",
      size,
      truncated: buf.length > cap,
      lineCount: content.split("\n").length,
      content,
    };
  }

  return {
    ok: true,
    path: trimmed,
    name,
    ext,
    kind: "binary",
    mime: BINARY_MIMES[ext] ?? "application/octet-stream",
    size,
  };
}

export function registerScoutMcpApps(
  server: McpServer,
  deps: ScoutMcpAppsDependencies,
): void {
  const frameDomains = resolveScoutMcpAppFrameDomains(deps.frameDomains);
  const resourceMeta = {
    ui: {
      prefersBorder: false,
      csp: { frameDomains },
    },
  };

  // 1. Register ui:// resources (SEP-1865 MCP Apps)
  server.registerResource(
    "scout-flight-tail-app",
    SCOUT_FLIGHT_TAIL_APP_URI,
    {
      title: "Scout Flight Tail",
      description: "Live inline Scout task lifecycle and harness tail card.",
      mimeType: SCOUT_MCP_APP_MIME_TYPE,
      _meta: resourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: SCOUT_FLIGHT_TAIL_APP_URI,
          mimeType: SCOUT_MCP_APP_MIME_TYPE,
          text: SCOUT_FLIGHT_TAIL_APP_HTML,
        },
      ],
    }),
  );

  server.registerResource(
    "scout-artifacts-app",
    SCOUT_ARTIFACTS_APP_URI,
    {
      title: "Scout Artifacts & Flights",
      description: "Persistent Scout artifacts, live previews, and task lifecycle panel.",
      mimeType: SCOUT_MCP_APP_MIME_TYPE,
      _meta: resourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: SCOUT_ARTIFACTS_APP_URI,
          mimeType: SCOUT_MCP_APP_MIME_TYPE,
          text: SCOUT_ARTIFACTS_APP_HTML,
        },
      ],
    }),
  );

  server.registerResource(
    "scout-show-preview-app",
    SCOUT_SHOW_PREVIEW_APP_URI,
    {
      title: "Scout Show Preview",
      description: "Inline preview card for `scout show` packets, images, code, and review questions.",
      mimeType: SCOUT_MCP_APP_MIME_TYPE,
      _meta: resourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: SCOUT_SHOW_PREVIEW_APP_URI,
          mimeType: SCOUT_MCP_APP_MIME_TYPE,
          text: SCOUT_SHOW_PREVIEW_APP_HTML,
        },
      ],
    }),
  );

  // 2. App-only polling tool for live inline flight tails (zero LLM token cost)
  server.registerTool(
    "scout_flight_tail",
    {
      title: "Scout Flight Tail Snapshot",
      description: "App-only live flight progress, task lifecycle, and harness tail snapshot for Scout MCP Apps.",
      inputSchema: z.object({
        flightId: z.string().min(1),
        limit: z.number().int().min(1).max(60).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_APP_ONLY_TOOL_META,
    },
    async ({ flightId, limit }) => {
      const trimmed = flightId.trim();
      const flight = await deps.getFlight(trimmed);
      const events = await deps.readFlightTail({
        flightId: trimmed,
        sessionId: flight?.sessionId ?? null,
        limit: limit ?? 20,
      });
      const combinedText = [flight?.summary, flight?.output].filter(Boolean).join("\n");
      const files = extractSafeFilePaths(combinedText);
      const lifecycle = deriveFlightLifecycle(flight, events);
      const structuredContent = {
        flightId: flight?.id ?? trimmed,
        invocationId: flight?.invocationId ?? null,
        workId: flight?.workId ?? null,
        requesterId: flight?.requesterId ?? null,
        targetAgentId: flight?.targetAgentId ?? null,
        sessionId: flight?.sessionId ?? null,
        state: flight?.state ?? "unknown",
        phase: lifecycle.phase,
        terminal: lifecycle.terminal,
        canCancel: lifecycle.canCancel,
        host: lifecycle.host,
        harness: lifecycle.harness,
        durationMs: lifecycle.durationMs,
        summary: flight?.summary ?? null,
        output: flight?.output ?? null,
        error: flight?.error ?? null,
        startedAt: flight?.startedAt ?? null,
        completedAt: flight?.completedAt ?? null,
        lastActivityAt: flight?.lastActivityAt ?? null,
        followUrl: flight?.followUrl ?? null,
        files,
        events,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `Flight ${structuredContent.flightId} (${structuredContent.phase}): ${events.length} tail events`,
          },
        ],
        structuredContent,
      };
    },
  );

  // 3. App-only flight cancel tool (guarded by broker lifecycle check)
  server.registerTool(
    "scout_flight_cancel",
    {
      title: "Cancel Scout Flight (App)",
      description: "App-only broker flight cancel action for Scout MCP Apps.",
      inputSchema: z.object({
        flightId: z.string().trim().min(1).max(200),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_APP_ONLY_TOOL_META,
    },
    async ({ flightId }) => {
      if (!deps.cancelFlight) {
        const res = { ok: false, flightId, state: "unsupported", detail: "Flight cancellation is unavailable on this broker." };
        return { content: [{ type: "text" as const, text: res.detail }], structuredContent: res };
      }
      const result = await deps.cancelFlight(flightId);
      const state = result.state ?? (result.ok ? "cancelled" : result.code ?? "unchanged");
      const detail = result.detail ?? `Flight ${flightId}: ${state}`;
      const structuredContent: Record<string, unknown> = { ...result, flightId, state, detail };
      return {
        content: [{ type: "text" as const, text: result.ok ? `Flight ${flightId}: ${state}` : detail }],
        structuredContent,
      };
    },
  );

  // 4. App-only safe artifact preview tool (images, code, markdown, metadata across all views)
  server.registerTool(
    "scout_artifact_preview",
    {
      title: "Preview Scout Artifact (App)",
      description: "App-only safe preview reader for Scout artifacts and flight files across inline, aux_pane, and global views.",
      inputSchema: z.object({
        path: z.string().min(1),
        maxBytes: z.number().int().min(512).max(48_000).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_APP_ONLY_TOOL_META,
    },
    async ({ path, maxBytes }) => {
      const preview = readSafeArtifactPreview(path, maxBytes);
      return {
        content: [
          {
            type: "text" as const,
            text: preview.ok
              ? `Preview ${preview.name} (${preview.kind}, ${preview.size}B)`
              : `Preview failed for ${preview.name}: ${preview.error ?? "unreadable"}`,
          },
        ],
        structuredContent: { ...preview } as Record<string, unknown>,
      };
    },
  );

  // 5. Entrypoint tool for persistent Scout Artifacts & Flights panel (aux_pane + global)
  server.registerTool(
    "scout_artifacts",
    {
      title: "Scout",
      description:
        "Open the persistent Scout Artifacts & Flights panel showing Scout-generated artifacts (`scout show`), live previews, and task lifecycles.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ARTIFACTS_TOOL_META,
    },
    async ({ limit }) => {
      const capped = limit ?? 25;
      const [shows, rawFlights] = await Promise.all([
        deps.listShows(capped).catch(() => [] as ScoutMcpAppShowSummary[]),
        deps.listRecentFlights(capped).catch(() => [] as ScoutMcpAppFlightSummary[]),
      ]);
      const flights = rawFlights.map((f) => {
        const lc = deriveFlightLifecycle(f);
        return {
          id: f.id,
          invocationId: f.invocationId ?? undefined,
          workId: f.workId ?? undefined,
          state: f.state,
          phase: lc.phase,
          terminal: lc.terminal,
          canCancel: lc.canCancel,
          host: lc.host ?? undefined,
          harness: lc.harness ?? undefined,
          durationMs: lc.durationMs ?? undefined,
          targetAgentId: f.targetAgentId ?? undefined,
          summary: f.summary ?? f.output ?? undefined,
          error: f.error ?? undefined,
          startedAt: f.startedAt ?? undefined,
          completedAt: f.completedAt ?? undefined,
          followUrl: f.followUrl ?? undefined,
          files: extractSafeFilePaths([f.summary, f.output].filter(Boolean).join("\n")),
        };
      });
      const activeCount = flights.filter((f) => !f.terminal).length;
      const structuredContent = {
        generatedAt: Date.now(),
        counts: { shows: shows.length, flights: flights.length, activeFlights: activeCount },
        shows,
        flights,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `Scout panel: ${shows.length} artifacts, ${flights.length} recent flights (${activeCount} active).`,
          },
        ],
        structuredContent,
      };
    },
  );
}
