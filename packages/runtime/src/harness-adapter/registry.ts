import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { resolveScoutHome, type ScoutHomeOptions } from "../scout-home.js";
import {
  createConfigDrivenAcpAdapter,
  loadAcpHarnessManifestFile,
  type AcpHarnessManifest,
} from "./acp-config-adapter.js";
import { wrapHarnessAdapter } from "./guard.js";
import type {
  DecisionResponder,
  GuardedHarnessAdapter,
  HarnessAdapter,
  HarnessDescription,
} from "./types.js";

/**
 * Built-in observe-only manifest for generic JSONL session logs.
 *
 * Notice: zero harness-specific branches live in the registry. Every built-in
 * or user-installed harness is registered purely as data or a HarnessAdapter.
 */
export const GENERIC_JSONL_MANIFEST: AcpHarnessManifest = {
  schemaVersion: 1,
  id: "generic-jsonl",
  displayName: "Generic JSONL Transcript",
  transport: "observe-only",
  args: [],
  permissionMode: "interactive",
  models: [],
  requestTimeoutMs: 30_000,
  observe: {
    format: "jsonl",
    extensions: [".jsonl", ".ndjson"],
  },
};

export interface HarnessAdapterRegistryOptions {
  /** Override `~/.openscout/harnesses` directory when loading user manifests. */
  readonly harnessesDir?: string;
  readonly scoutHome?: ScoutHomeOptions;
  /** Optional default DecisionResponder bound to every registered adapter. */
  readonly defaultResponder?: DecisionResponder;
  /** Include the schema-agnostic generic-jsonl observer by default (default: true). */
  readonly includeGenericJsonl?: boolean;
}

export interface ManifestLoadIssue {
  readonly filePath: string;
  readonly error: string;
}

/**
 * Central HarnessAdapter registry.
 *
 * Loads built-in descriptors + user JSON manifests from `~/.openscout/harnesses/*.json`,
 * wraps every registered adapter through `wrapHarnessAdapter` (enforcing no-auto-approve,
 * <= 512 B summary bounds, rawRef integrity, and live drift metering), and contains zero
 * hardcoded harness switches.
 */
export class HarnessAdapterRegistry {
  private readonly adapters = new Map<string, GuardedHarnessAdapter>();
  private readonly defaultResponder?: DecisionResponder;
  private readonly harnessesDir: string;

  constructor(options: HarnessAdapterRegistryOptions = {}) {
    this.defaultResponder = options.defaultResponder;
    this.harnessesDir = options.harnessesDir ?? join(resolveScoutHome(options.scoutHome), "harnesses");
    if (options.includeGenericJsonl !== false) {
      this.registerManifest(GENERIC_JSONL_MANIFEST);
    }
  }

  /** Register any HarnessAdapter implementation; immediately enforces boundary invariants. */
  register(adapter: HarnessAdapter, responder?: DecisionResponder): GuardedHarnessAdapter {
    const guarded = wrapHarnessAdapter(adapter, {
      defaultResponder: responder ?? this.defaultResponder,
    });
    this.adapters.set(guarded.id, guarded);
    return guarded;
  }

  /** Register a data-driven manifest (JSON object) through the single config ACP engine. */
  registerManifest(rawManifest: unknown, responder?: DecisionResponder): GuardedHarnessAdapter {
    const adapter = createConfigDrivenAcpAdapter(rawManifest);
    return this.register(adapter, responder);
  }

  /** Load every `*.json` manifest from `~/.openscout/harnesses/` (or an explicit directory). */
  async loadFromDirectory(dir: string = this.harnessesDir): Promise<{
    loaded: GuardedHarnessAdapter[];
    issues: ManifestLoadIssue[];
  }> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return { loaded: [], issues: [] };
    }

    const loaded: GuardedHarnessAdapter[] = [];
    const issues: ManifestLoadIssue[] = [];
    const jsonFiles = entries
      .filter((name) => extname(name).toLowerCase() === ".json")
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of jsonFiles) {
      const filePath = join(dir, fileName);
      try {
        const manifest = await loadAcpHarnessManifestFile(filePath);
        loaded.push(this.registerManifest(manifest));
      } catch (error) {
        issues.push({
          filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { loaded, issues };
  }

  get(id: string): GuardedHarnessAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): GuardedHarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      const available = this.listIds();
      throw new Error(
        `Unknown harness adapter "${id}". Registered adapters: ${available.length > 0 ? available.join(", ") : "(none)"}`,
      );
    }
    return adapter;
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  listIds(): string[] {
    return [...this.adapters.keys()].sort((a, b) => a.localeCompare(b));
  }

  list(): GuardedHarnessAdapter[] {
    return [...this.adapters.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async describeAll(): Promise<HarnessDescription[]> {
    return await Promise.all(this.list().map((adapter) => adapter.describe()));
  }
}

export function createHarnessAdapterRegistry(
  options?: HarnessAdapterRegistryOptions,
): HarnessAdapterRegistry {
  return new HarnessAdapterRegistry(options);
}
