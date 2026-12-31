import { basename, join } from "node:path";
import { inspectHomeLayoutStatus, runHomeMigration } from "@openscout/runtime/config";
import { readSystemdUnitServiceDefinition } from "@openscout/runtime/daemon";
import type { HostInventory } from "../lib/host/inventory.ts";
import { assertHomeMigrationWritersStopped } from "./commands/home.ts";
import { bunGlobalLayout, type InstallAllPartResult, type resolveInstallAllDependencies } from "./commands/install-all.ts";

type Dependencies = ReturnType<typeof resolveInstallAllDependencies>;

/** Inspect before installing. A different instance, override or package must never
 * be restarted just because a broker happens to respond on the default port. */
export function planLinuxUpdate(host: HostInventory, deps: Dependencies, engine?: string) {
  const { env, home } = deps;
  const { runtime, cli } = host.facets;
  const layout = bunGlobalLayout(env, home);
  const checked = new Set<string>();
  function checkBun(command: string) {
    if (!engine || checked.has(command)) return;
    const result = deps.run(command, ["--version"], { env, timeoutMs: 5_000 });
    const version = result.stdout.trim();
    if (result.status !== 0 || !Bun.semver.satisfies(version, engine)) {
      throw new Error(`Scout needs Bun ${engine}. Update ${command} (found ${version || "no version"}) and retry.`);
    }
    checked.add(command);
  }
  checkBun(deps.exists(layout.bun) && cli.source === "bun" ? layout.bun : "bun");
  const service = runtime.service;
  const migration = { env, home, platform: "linux" as const };
  const status = inspectHomeLayoutStatus(migration);
  const migrate = status.migrationPending;
  if (status.conflicts || status.refused || (migrate && (!service || basename(service.path) !== "scout.service"))) {
    throw new Error("Review 'scout home migrate --dry-run' and finish migration with services stopped before updating.");
  }
  if (runtime.findings.some(f => f.code === "runtime.support-directory-drift")
      && !(migrate && service?.supportDirectory === status.paths.legacySupportDir)) {
    throw new Error("The broker uses another state directory. Review its service definition.");
  }
  if (!service) {
    if (runtime.install === "installed") throw new Error("Cannot read Scout user service.");
    return null;
  }
  const unit = basename(service.path);
  if (unit !== "scout.service" && unit !== "openscout.service") throw new Error("Select the shared Scout user service.");
  const text = deps.readFile(service.path);
  const definition = text && readSystemdUnitServiceDefinition(text, home);
  if (!definition) throw new Error(`Cannot read ${service.path}`);
  const argv = definition.execStart;
  const explicit = argv.length === 3 && basename(argv[0]) === "bun";
  const entry = argv[explicit ? 1 : 0];
  const root = cli.path?.slice(0, cli.path.lastIndexOf("/bin/"));
  if (!root?.endsWith("/node_modules/@openscout/scout") || !entry || argv.length !== (explicit ? 3 : 2)
      || argv.at(-1) !== "broker" || deps.realPath(entry) !== join(root, "bin/openscout-runtime.mjs")) {
    throw new Error(`${unit} does not run this Scout package. Check ExecStart before updating.`);
  }
  if (engine) {
    const path = definition.environment.PATH;
    const bun = explicit ? argv[0] : path && Bun.which("bun", { PATH: path });
    if (!bun) throw new Error(`Cannot verify Bun on the PATH of ${unit}. Check the user unit.`);
    checkBun(bun);
  }
  function systemctl(...args: string[]) {
    const result = deps.run("systemctl", ["--user", ...args], { env, timeoutMs: 45_000 });
    if (result.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed: ${result.stderr.trim() || result.error || result.status}`);
    return result.stdout;
  }
  const servicePath = service.path;
  function inspect() {
    const output = systemctl("show", unit, "--property=ActiveState,FragmentPath,DropInPaths,NeedDaemonReload");
    const fields = new Map(output.trim().split("\n").map(line => [line.split("=")[0], line.slice(line.indexOf("=") + 1)]));
    const state = fields.get("ActiveState");
    if (fields.get("FragmentPath") !== servicePath || fields.get("DropInPaths") !== "" || fields.get("NeedDaemonReload") !== "no"
        || (state !== "active" && state !== "inactive") || deps.readFile(servicePath) !== text) {
      throw new Error(`Review systemctl --user status ${unit} and its overrides before updating.`);
    }
    return state === "active";
  }
  const active = inspect();
  if (active !== (runtime.run === "running") || (active && runtime.details.healthOk !== true)) throw new Error(`Broker health and ${unit} disagree. Run scout doctor before updating.`);
  return {
    active, migrate, paths: status.paths,
    async apply(part: InstallAllPartResult, cliPart: InstallAllPartResult, version: string, check: boolean) {
      part.before = part.after = runtime.version;
      if (!active && !migrate) {
        part.message = `${unit} is inactive and will stay stopped`;
        return;
      }
      const change = migrate || runtime.version !== version || ["would-change", "installed", "moved", "updated"].includes(cliPart.status);
      if (!change || check) {
        part.status = change ? "would-change" : "up-to-date";
        part.message = (migrate ? "Migrate Scout home. " : "") + (active && change ? `Restart ${unit}` : unit);
        return;
      }
      if (deps.realPath(entry) !== join(root, "bin/openscout-runtime.mjs")) throw new Error("Updated runtime entry is missing or changed owner.");
      if (inspect() !== active) throw new Error(`${unit} changed during installation. Check its status.`);
      if (migrate) {
        if (active) systemctl("stop", unit);
        try {
          await runHomeMigration({ ...migration, assertWritersStopped: () => assertHomeMigrationWritersStopped({ env }) });
          systemctl("daemon-reload");
        } catch (error) {
          throw new Error(`Check scout home status before starting ${unit}. ${error}`);
        }
      }
      if (active) systemctl(migrate ? "start" : "restart", unit);
      part.status = active ? "updated" : "skipped";
      part.message = active ? `Restarted ${unit}` : `Migrated Scout home. ${unit} remains inactive`;
      if (active) part.after = version;
    },
  };
}
