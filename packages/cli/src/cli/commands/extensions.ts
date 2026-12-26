import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  extractScoutExtensionArchiveBytes,
  extractScoutExtensionArchiveFile,
  fetchOfficialReleaseExtensionArchive,
  isScoutExtensionArchivePath,
  normalizeSha256Hex,
  OFFICIAL_SCOUT_EXTENSIONS,
  OFFICIAL_SCOUT_RELEASE_REPO,
  type FetchLike,
} from "../extensions/extension-archive.ts";
import { runExtensionInputPermissions } from "../extensions/extension-input-permissions.ts";
import { scoutExtensionTreeDigest } from "../extensions/extension-tree-digest.ts";
import { mutateScoutExtension, readScoutExtensionInstallReceipt, ScoutExtensionInstallError, type ScoutExtensionInstallOptions } from "../extensions/extension-install.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { listScoutExtensions, scoutExtensionsHome } from "../extensions/extensions.ts";
import { renderScoutExtensionLines } from "../help.ts";
import { EXTENSION_GUIDE } from "../extensions/extension-guide.ts";

const EXTENSIONS_HELP = `scout extensions — Manage installed CLI extensions

${EXTENSION_GUIDE}

scout extensions                                 List installed and refused extensions
scout extensions install <verb> <dir|tgz>        Install a trusted prebuilt local directory or .tar.gz/.tgz
scout extensions install <verb> --from-release [vX.Y.Z|latest]
                                                 Install an official release archive (${OFFICIAL_SCOUT_EXTENSIONS.join(", ")})
scout extensions update <verb> <dir|tgz|--from-release [vX.Y.Z|latest]>
                                                 Atomically activate a new artifact
scout extensions remove <verb>                   Remove a managed install; block legacy fallback
scout extensions receipt <verb>                  Read the selected generation's publication receipt
scout extensions tree-digest <directory>         Read the canonical full-tree identity (no install)
scout extensions permissions list|inspect|grant|revoke  Manage explicit exact-tree input grants

Archive options:
  --sha256 <64-hex>               Verify exact archive SHA-256 before extraction
  --from-release [vX.Y.Z|latest]  Fetch official archive + scout-ext-sha256sums.txt from
                                  https://github.com/${OFFICIAL_SCOUT_RELEASE_REPO} (HTTPS only)

Inspect: permissions inspect <verb>
Grant: permissions grant <verb> --tree-digest <digest> --declaration-digest <digest>
       --input distribution-key --destination <URL> --acknowledge-unknown-origin
Revoke: permissions revoke <grant-id>
No key literals, automatic grants or publisher continuity are supported.

Conditional install: --expect-absent --operation-id <id>
Conditional update:  --expect-generation <absolute-dir> --expect-tree-digest <tree-digest> --operation-id <id>
Conditions are checked under the installer lock. Without them, explicit install,
update and re-enable behavior is unchanged. --operation-id is also optional alone.

Artifacts need extension.json (api: 1 or 2, version, summary, command) and a bundled
executable inside the directory. Local directories are zero-network; no install hooks
or PATH search. Built-ins still win; installing mesh does not flip scout mesh. Updates
retain old generations for explicit rollback via update <verb> <old-artifact-dir>.
Unmanaged directories/links are never overwritten. See docs/cli-extensions.md
and docs/extension-install-conditions.md for conditions and receipt recovery.`;

const EXTENSION_USAGE = "usage: scout extensions install|update <verb> <dir|tgz|--from-release [tag]> [options], or remove|receipt <verb>";

function mutationOptions(args: string[]): ScoutExtensionInstallOptions {
  const values = new Map<string, string>(); let absent = false;
  const invalid = () => new ScoutExtensionInstallError("EXTENSION_CONDITION_INVALID", "use --expect-absent or both --expect-generation <absolute-dir> and --expect-tree-digest <tree-digest>, with --operation-id <id>; flags must not repeat");
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flag === "--expect-absent") { if (absent) throw invalid(); absent = true; }
    else if (["--expect-generation", "--expect-tree-digest", "--operation-id"].includes(flag)) {
      const value = args[++index];
      if (!value || value.startsWith("--") || values.has(flag)) throw invalid();
      values.set(flag, value);
    } else throw invalid();
  }
  const generation = values.get("--expect-generation"), treeDigest = values.get("--expect-tree-digest");
  if ((absent && (generation !== undefined || treeDigest !== undefined)) || (generation === undefined) !== (treeDigest === undefined)) throw invalid();
  return { operationId: values.get("--operation-id"), expected: absent ? { absent: true } : generation !== undefined ? { generation, treeDigest: treeDigest! } : undefined };
}

type ParsedMutationArgs = {
  source?: string;
  fromRelease?: string;
  sha256?: string;
  options: ScoutExtensionInstallOptions;
};

function parseMutationArgs(action: "install" | "update" | "remove", rest: string[]): ParsedMutationArgs {
  if (action === "remove") {
    return { options: mutationOptions(rest) };
  }
  if (rest.length === 0) {
    throw new ScoutCliError(EXTENSION_USAGE);
  }
  let source: string | undefined;
  let flagTokens = rest;
  if (!rest[0]!.startsWith("--")) {
    source = rest[0]!;
    flagTokens = rest.slice(1);
  }
  let fromRelease: string | undefined;
  let sha256: string | undefined;
  const conditionTokens: string[] = [];
  for (let index = 0; index < flagTokens.length; index++) {
    const token = flagTokens[index]!;
    if (token === "--from-release") {
      if (fromRelease !== undefined) throw new ScoutCliError("--from-release must not be repeated");
      if (source !== undefined) throw new ScoutCliError("cannot combine a local source path with --from-release");
      const next = flagTokens[index + 1];
      if (next && !next.startsWith("--")) {
        fromRelease = next;
        index += 1;
      } else {
        fromRelease = "latest";
      }
    } else if (token === "--sha256") {
      if (sha256 !== undefined) throw new ScoutCliError("--sha256 must not be repeated");
      const value = flagTokens[++index];
      if (!value || value.startsWith("--")) throw new ScoutCliError("--sha256 requires a 64-character hex digest");
      sha256 = normalizeSha256Hex(value);
    } else if (["--expect-generation", "--expect-tree-digest", "--operation-id"].includes(token)) {
      conditionTokens.push(token);
      const next = flagTokens[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        conditionTokens.push(next);
        index += 1;
      }
    } else {
      conditionTokens.push(token);
    }
  }
  if (source === undefined && fromRelease === undefined) {
    throw new ScoutCliError(EXTENSION_USAGE);
  }
  const options = mutationOptions(conditionTokens);
  if (sha256 !== undefined && fromRelease === undefined && source !== undefined && !isScoutExtensionArchivePath(source)) {
    throw new ScoutCliError("--sha256 is only supported with .tar.gz/.tgz archives or --from-release");
  }
  return { source, fromRelease, sha256, options };
}

export async function runExtensionsCommand(
  context: ScoutCommandContext,
  args: string[],
  commandOptions?: { fetchImpl?: FetchLike },
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(EXTENSIONS_HELP);
    return;
  }
  if (args[0] === "permissions") { runExtensionInputPermissions(context, args.slice(1)); return; }
  if (args[0] === "tree-digest") {
    if (args.length !== 2) throw new ScoutCliError("usage: scout extensions tree-digest <directory>");
    context.output.writeValue({ treeDigest: scoutExtensionTreeDigest(args[1]!) }, value => value.treeDigest);
    return;
  }
  if (args.length) {
    const [action, name] = args;
    if (!["install", "update", "remove", "receipt"].includes(action!) || !name || (action === "receipt" && args.length !== 2)) {
      throw new ScoutCliError(EXTENSION_USAGE);
    }
    try {
      let receipt;
      if (action === "receipt") {
        receipt = readScoutExtensionInstallReceipt(name, context.env);
      } else {
        const mutationAction = action as "install" | "update" | "remove";
        const parsed = parseMutationArgs(mutationAction, args.slice(2));
        if (mutationAction === "remove") {
          receipt = mutateScoutExtension("remove", name, undefined, context.env, parsed.options);
        } else if (parsed.fromRelease !== undefined) {
          const fetched = await fetchOfficialReleaseExtensionArchive(name, {
            tag: parsed.fromRelease,
            expectedSha256: parsed.sha256,
            fetchImpl: commandOptions?.fetchImpl,
          });
          const extracted = extractScoutExtensionArchiveBytes(fetched.archiveBytes, {
            expectedSha256: fetched.sha256,
            label: fetched.assetName,
          });
          try {
            receipt = mutateScoutExtension(mutationAction, name, extracted.artifactDir, context.env, parsed.options);
          } finally {
            rmSync(extracted.tempDir, { recursive: true, force: true });
          }
        } else if (parsed.source !== undefined && isScoutExtensionArchivePath(parsed.source)) {
          const extracted = extractScoutExtensionArchiveFile(parsed.source, {
            expectedSha256: parsed.sha256,
          });
          try {
            receipt = mutateScoutExtension(mutationAction, name, extracted.artifactDir, context.env, parsed.options);
          } finally {
            rmSync(extracted.tempDir, { recursive: true, force: true });
          }
        } else {
          receipt = mutateScoutExtension(mutationAction, name, parsed.source, context.env, parsed.options);
        }
      }
      context.output.writeValue(receipt, value => `${value.name}: ${value.status}${value.version ? ` (${value.version})` : ""}`);
    } catch (error) {
      if (error instanceof ScoutCliError) throw error;
      if (error instanceof ScoutExtensionInstallError && context.output.mode === "json") {
        // Only expose a pointer after the read-only reader verifies the live selection.
        let lastReceipt: string | undefined;
        try {
          const current = readScoutExtensionInstallReceipt(name, context.env);
          lastReceipt = join(current.home, ".receipts", name, `${current.publishedGeneration.split("/").pop()}.json`);
        } catch { /* Unknown or unsafe metadata is not a recovery pointer. */ }
        // context.stderr uses a raw stream write, never a color-aware console formatter.
        context.stderr(JSON.stringify({ schema: "scout.cli.extension-install-error/v1", error: error.code, message: error.message,
          ...(lastReceipt === undefined ? {} : { lastReceipt }) }));
        process.exitCode = 1;
        return;
      }
      throw new ScoutCliError(error instanceof ScoutExtensionInstallError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "extension installation failed");
    }
    return;
  }
  const installed = listScoutExtensions(context.env);
  context.output.writeValue({ home: scoutExtensionsHome(context.env), extensions: installed }, (value) => [
    `Extensions home: ${value.home}`,
    renderScoutExtensionLines(value.extensions),
    ...value.extensions.filter((extension) => extension.refused).map((extension) => `\n${extension.refused}`),
  ].join("\n"));
}
