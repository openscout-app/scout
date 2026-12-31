import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { readComputerLease, type ScoutComputerClient } from "@openscout/runtime";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";

export type ComputerVerifyStep =
  | { kind: "navigate"; url: string; waitMs?: number }
  | { kind: "key"; key: string; modifiers?: string[]; waitMs?: number }
  | { kind: "type"; text: string; waitMs?: number }
  | { kind: "click"; x: number; y: number; waitMs?: number }
  | { kind: "scroll"; x: number; y: number; deltaY?: number; deltaX?: number; waitMs?: number }
  | { kind: "wait"; ms: number }
  | { kind: "snapshot"; name?: string; full?: boolean }
  | { kind: "ocr" }
  | { kind: "assert-text"; contains: string; caseSensitive?: boolean }
  | { kind: "assert-absent"; contains: string; caseSensitive?: boolean };

export interface ComputerVerifyPlan {
  title?: string;
  bundleId?: string;
  width?: number;
  height?: number;
  pip?: boolean;
  sharing?: "private" | "watch" | "act";
  agent?: string;
  consentTimeoutMs?: number;
  steps: ComputerVerifyStep[];
}

export interface ComputerVerifyStepResult {
  index: number;
  kind: ComputerVerifyStep["kind"];
  status: "passed" | "failed";
  detail?: string;
  artifactPath?: string;
  durationMs: number;
}

export interface ComputerVerifyReport {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  title: string;
  bundleId: string;
  leaseId?: string;
  screenId?: string;
  outDir: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  assertionsPassed: number;
  assertionsFailed: number;
  artifacts: string[];
  reportPath: string;
  markdownPath: string;
  showUrl?: string;
  steps: ComputerVerifyStepResult[];
  error?: string;
}

export interface ComputerVerifyDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  publishShow?: (opts: {
    context: ScoutCommandContext;
    paths: string[];
    title: string;
    caption: string;
  }) => Promise<string | undefined>;
}

const VERIFY_HELP = `scout computer verify — Autonomous off-screen visual QA on a private Agent Space

Usage:
  scout computer verify --url <url> [--expect <text>]... [--forbid <text>]... [--scroll <n>]
                        [--bundle-id <id>] [--width <n> --height <n>] [--pip]
                        [--out <dir>] [--title <text>] [--show] [--agent <name>]
                        [--consent-timeout <seconds>] [--json]
  scout computer verify --plan <verify.json> [--out <dir>] [--title <text>] [--pip] [--show] [--json]

Opens a scoped drive lease and an off-screen Agent Space (PiP off by default),
drives the target browser or Mac app through the verification steps, captures
keyframe snapshots and OCR text, checks every assertion, always closes the space
and releases the lease, writes verify-report.json + VERIFY.md, and optionally
publishes a clickable Scout Show verification receipt (--show).`;

const VERIFY_BOOLEAN_FLAGS = new Set(["pip", "no-pip", "show", "json", "help"]);

function parseVerifyArgs(args: string[]): {
  flags: Record<string, string | boolean>;
  expect: string[];
  forbid: string[];
  help: boolean;
} {
  const flags: Record<string, string | boolean> = {};
  const expect: string[] = [];
  const forbid: string[] = [];
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      throw new ScoutCliError(`Unexpected argument for scout computer verify: ${arg}`);
    }
    const eq = arg.indexOf("=");
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (VERIFY_BOOLEAN_FLAGS.has(key) && eq < 0) {
      flags[key] = true;
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
    if (value === undefined || (eq < 0 && value.startsWith("--"))) {
      throw new ScoutCliError(`--${key} needs a value`);
    }
    if (key === "expect") {
      expect.push(value);
    } else if (key === "forbid") {
      forbid.push(value);
    } else {
      flags[key] = value;
    }
  }
  return { flags, expect, forbid, help };
}

function numOpt(raw: string | boolean | undefined, name: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new ScoutCliError(`--${name} must be a number`);
  return parsed;
}

function strOpt(raw: string | boolean | undefined): string | undefined {
  return typeof raw === "string" ? raw : undefined;
}

function sanitizeFilename(input: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "capture";
}

function extractInspectText(data: unknown): string {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown) => {
    if (!node) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      for (const key of ["title", "value", "label", "description", "text", "roleDescription"]) {
        if (typeof rec[key] === "string") walk(rec[key]);
      }
      for (const key of ["elements", "children", "nodes", "windows"]) {
        if (rec[key]) walk(rec[key]);
      }
    }
  };
  walk(data);
  return out.join("\n");
}

function extractOcrText(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const record = data as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  const list = Array.isArray(record.blocks) ? record.blocks : Array.isArray(record.lines) ? record.lines : undefined;
  if (list) {
    return list
      .map((line) => {
        if (typeof line === "string") return line;
        if (line && typeof line === "object" && typeof (line as Record<string, unknown>).text === "string") {
          return (line as Record<string, unknown>).text as string;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof record.output === "string") return record.output;
  return "";
}

function defaultVerifyAgent(env: NodeJS.ProcessEnv): string {
  if (env.ANTIGRAVITY_CONVERSATION_ID) return "antigravity";
  if (env.CODEX_THREAD_ID) return "codex";
  if (env.CLAUDE_CODE_SESSION_ID) return "claude";
  return "scout-verify";
}

function buildPlanFromFlags(
  flags: Record<string, string | boolean>,
  expect: string[],
  forbid: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ComputerVerifyPlan {
  const planPath = strOpt(flags.plan);
  if (planPath) {
    const resolved = resolve(cwd, planPath);
    if (!existsSync(resolved)) {
      throw new ScoutCliError(`Verify plan not found: ${resolved}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resolved, "utf8"));
    } catch (error) {
      throw new ScoutCliError(`Could not parse verify plan JSON: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as ComputerVerifyPlan).steps)) {
      throw new ScoutCliError("Verify plan JSON must contain a steps array");
    }
    const plan = parsed as ComputerVerifyPlan;
    return {
      ...plan,
      ...(strOpt(flags.title) ? { title: strOpt(flags.title) } : {}),
      ...(strOpt(flags["bundle-id"]) ? { bundleId: strOpt(flags["bundle-id"]) } : {}),
      ...(flags.pip ? { pip: true } : flags["no-pip"] ? { pip: false } : {}),
      ...(strOpt(flags.agent) ? { agent: strOpt(flags.agent) } : {}),
      ...(numOpt(flags.width, "width") ? { width: numOpt(flags.width, "width") } : {}),
      ...(numOpt(flags.height, "height") ? { height: numOpt(flags.height, "height") } : {}),
      ...(numOpt(flags["consent-timeout"], "consent-timeout")
        ? { consentTimeoutMs: numOpt(flags["consent-timeout"], "consent-timeout")! * 1000 }
        : {}),
      steps: [
        ...plan.steps,
        ...expect.map((contains): ComputerVerifyStep => ({ kind: "assert-text", contains })),
        ...forbid.map((contains): ComputerVerifyStep => ({ kind: "assert-absent", contains })),
      ],
    };
  }

  const url = strOpt(flags.url);
  const bundleId = strOpt(flags["bundle-id"]) ?? "com.apple.Safari";
  if (!url && expect.length === 0 && forbid.length === 0) {
    throw new ScoutCliError("scout computer verify requires --url <url>, --plan <file.json>, or --expect/--forbid");
  }

  const scrollCount = Math.max(0, Math.min(8, Math.floor(numOpt(flags.scroll, "scroll") ?? 0)));
  const steps: ComputerVerifyStep[] = [];
  if (url) {
    steps.push({ kind: "navigate", url, waitMs: 2200 });
  }
  steps.push({ kind: "snapshot", name: "01-initial" });
  steps.push({ kind: "ocr" });
  for (let i = 1; i <= scrollCount; i += 1) {
    steps.push({ kind: "key", key: "space", waitMs: 800 });
    steps.push({ kind: "snapshot", name: `${String(i + 1).padStart(2, "0")}-scroll-${i}` });
    steps.push({ kind: "ocr" });
  }
  for (const contains of expect) {
    steps.push({ kind: "assert-text", contains });
  }
  for (const contains of forbid) {
    steps.push({ kind: "assert-absent", contains });
  }

  return {
    title: strOpt(flags.title) ?? (url ? `Visual QA: ${url}` : `Visual QA: ${bundleId}`),
    bundleId,
    width: numOpt(flags.width, "width") ?? 1440,
    height: numOpt(flags.height, "height") ?? 900,
    pip: Boolean(flags.pip),
    sharing: "watch",
    agent: strOpt(flags.agent) ?? defaultVerifyAgent(env),
    consentTimeoutMs: (numOpt(flags["consent-timeout"], "consent-timeout") ?? 30) * 1000,
    steps,
  };
}

function renderVerifyMarkdown(report: ComputerVerifyReport): string {
  const lines = [
    `# ${report.title}`,
    "",
    `- **Verdict**: ${report.verdict}`,
    `- **Target**: \`${report.bundleId}\``,
    `- **Duration**: ${(report.durationMs / 1000).toFixed(1)}s`,
    `- **Assertions**: ${report.assertionsPassed} passed, ${report.assertionsFailed} failed`,
    ...(report.leaseId ? [`- **Lease**: \`${report.leaseId}\``] : []),
    ...(report.screenId ? [`- **Agent Space**: \`${report.screenId}\``] : []),
    ...(report.error ? [`- **Error**: ${report.error}`] : []),
    "",
    "## Steps",
    "",
    "| # | Step | Status | Detail | Duration |",
    "| --- | --- | --- | --- | --- |",
    ...report.steps.map((step) => {
      const detail = (step.detail ?? (step.artifactPath ? basename(step.artifactPath) : "—")).replace(/\|/g, "\\|");
      return `| ${step.index + 1} | \`${step.kind}\` | ${step.status.toUpperCase()} | ${detail} | ${step.durationMs}ms |`;
    }),
    "",
  ];
  return lines.join("\n");
}

async function defaultPublishShow(opts: {
  context: ScoutCommandContext;
  paths: string[];
  title: string;
  caption: string;
}): Promise<string | undefined> {
  const baseUrl = resolveScoutBrokerUrl();
  const agentId = await resolveScoutSenderId(null, opts.context.cwd, opts.context.env);
  const resolvedPaths = opts.paths.map((p) => resolve(opts.context.cwd, p));
  const body = {
    ...(resolvedPaths.length === 1 ? { path: resolvedPaths[0] } : { paths: resolvedPaths }),
    title: opts.title,
    caption: opts.caption,
    audience: "review",
    caller: {
      actorId: agentId,
      currentDirectory: opts.context.cwd,
    },
  };
  const result = await requestScoutBrokerJson<{ url?: string }>(baseUrl, "/v1/shows", {
    method: "POST",
    body,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl) ?? undefined,
  });
  return result.url;
}

export async function runComputerVerify(
  context: ScoutCommandContext,
  client: ScoutComputerClient,
  plan: ComputerVerifyPlan,
  options: {
    outDir: string;
    show?: boolean;
  },
  deps: ComputerVerifyDeps = {},
): Promise<ComputerVerifyReport> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const publishShow = deps.publishShow ?? defaultPublishShow;

  const startedAtMs = now();
  const bundleId = plan.bundleId ?? "com.apple.Safari";
  const title = plan.title ?? `Visual QA: ${bundleId}`;
  const outDir = resolve(context.cwd, options.outDir);
  mkdirSync(outDir, { recursive: true });

  const stepResults: ComputerVerifyStepResult[] = [];
  const artifacts: string[] = [];
  const ocrChunks: string[] = [];
  let assertionsPassed = 0;
  let assertionsFailed = 0;
  let leaseId: string | undefined;
  let driveToken: string | undefined;
  let screenId: string | undefined;
  let fatalError: string | undefined;

  const status = await client.status();
  if (!status.available || !status.agentConnected) {
    throw new ScoutCliError(
      "Scout Computer is not available or its host agent is disconnected. Run `scout computer status` first.",
    );
  }

  const beginReceipt = await client.driveBegin({
    task: title,
    targets: ["agent-screen", bundleId],
    tiers: ["read", "act"],
    screen: "agent",
    agent: plan.agent ?? "scout-verify",
    mode: "background",
    revealDriveToken: true,
  });
  if (!beginReceipt.ok || !beginReceipt.leaseId) {
    throw new ScoutCliError(beginReceipt.error ?? "Could not begin scoped drive lease for verification");
  }
  leaseId = beginReceipt.leaseId;
  const beginData = beginReceipt.data as { consent?: string; driveToken?: string } | undefined;
  driveToken = typeof beginData?.driveToken === "string" ? beginData.driveToken : undefined;

  const ref = {
    leaseId,
    ...(driveToken ? { driveToken } : {}),
  };

  try {
    // Wait for consent activation if pending
    if (beginData?.consent === "pending") {
      const deadline = now() + (plan.consentTimeoutMs ?? 30_000);
      let active = false;
      while (now() < deadline) {
        const driveState = await client.driveStatus();
        const lease = driveState.leases.find((entry) => entry.leaseId === leaseId)
          ?? driveState.recentlyEnded?.find((entry) => entry.leaseId === leaseId);
        const reading = lease ? readComputerLease(lease) : undefined;
        if (reading?.state === "live") {
          active = true;
          break;
        }
        if (reading?.state === "ended") {
          throw new ScoutCliError(`Drive lease ${leaseId} ended before verification started. ${reading.detail} ${reading.next}`);
        }
        await sleep(500);
      }
      if (!active) {
        throw new ScoutCliError(`Timed out waiting for operator consent on lease ${leaseId}`);
      }
    }

    const openReceipt = await client.layerOpen({
      ...ref,
      apps: [bundleId],
      width: plan.width ?? 1440,
      height: plan.height ?? 900,
      pip: plan.pip ?? false,
      sharing: plan.sharing ?? "watch",
    });
    if (!openReceipt.ok) {
      throw new ScoutCliError(openReceipt.error ?? `Could not open Agent Space for ${bundleId}`);
    }
    const openData = openReceipt.data as { screenId?: string } | undefined;
    screenId = typeof openData?.screenId === "string" ? openData.screenId : undefined;
    const layerRef = {
      ...ref,
      ...(screenId ? { screenId } : {}),
    };

    let snapshotCounter = 0;

    for (let index = 0; index < plan.steps.length; index += 1) {
      const step = plan.steps[index]!;
      const stepStart = now();

      try {
        if (step.kind === "navigate") {
          await client.driveNote({ ...ref, line: `Verify ${index + 1}/${plan.steps.length}: open ${step.url}` }).catch(() => {});
          const focusBar = await client.act({ ...ref, kind: "key", target: { bundleId }, key: "l", modifiers: ["command"] });
          if (!focusBar.ok) throw new Error(focusBar.error ?? "Failed to focus browser address bar");
          const typed = await client.act({ ...ref, kind: "type", target: { bundleId }, text: step.url });
          if (!typed.ok) throw new Error(typed.error ?? `Failed to type URL ${step.url}`);
          const enter = await client.act({ ...ref, kind: "key", target: { bundleId }, key: "return" });
          if (!enter.ok) throw new Error(enter.error ?? "Failed to submit URL");
          if ((step.waitMs ?? 2000) > 0) await sleep(step.waitMs ?? 2000);
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: step.url,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "key") {
          await client.driveNote({ ...ref, line: `Verify ${index + 1}/${plan.steps.length}: key ${step.key}` }).catch(() => {});
          const res = await client.act({
            ...ref,
            kind: "key",
            target: { bundleId },
            key: step.key,
            ...(step.modifiers?.length ? { modifiers: step.modifiers } : {}),
          });
          if (!res.ok) throw new Error(res.error ?? `Failed key ${step.key}`);
          if (step.waitMs && step.waitMs > 0) await sleep(step.waitMs);
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: step.modifiers?.length ? `${step.modifiers.join("+")}+${step.key}` : step.key,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "type") {
          await client.driveNote({ ...ref, line: `Verify ${index + 1}/${plan.steps.length}: type text` }).catch(() => {});
          const res = await client.act({ ...ref, kind: "type", target: { bundleId }, text: step.text });
          if (!res.ok) throw new Error(res.error ?? "Failed to type text");
          if (step.waitMs && step.waitMs > 0) await sleep(step.waitMs);
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: `${step.text.length} chars`,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "click") {
          const res = await client.act({ ...ref, kind: "click", x: step.x, y: step.y });
          if (!res.ok) throw new Error(res.error ?? `Failed click (${step.x}, ${step.y})`);
          if (step.waitMs && step.waitMs > 0) await sleep(step.waitMs);
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: `(${step.x}, ${step.y})`,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "scroll") {
          const res = await client.act({
            ...ref,
            kind: "scroll",
            x: step.x,
            y: step.y,
            deltaY: step.deltaY ?? -400,
            deltaX: step.deltaX ?? 0,
          });
          if (!res.ok) throw new Error(res.error ?? "Failed scroll");
          if (step.waitMs && step.waitMs > 0) await sleep(step.waitMs);
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: `dy=${step.deltaY ?? -400}`,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "wait") {
          await sleep(Math.max(0, step.ms));
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: `${step.ms}ms`,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "snapshot") {
          snapshotCounter += 1;
          const fileName = `${sanitizeFilename(step.name ?? `${String(snapshotCounter).padStart(2, "0")}-snapshot`)}.png`;
          const destPath = join(outDir, fileName);
          await client.driveNote({ ...ref, line: `Verify ${index + 1}/${plan.steps.length}: snapshot ${fileName}` }).catch(() => {});
          const snap = await client.layerSnapshot({ ...layerRef, full: step.full ?? true });
          if (!snap.ok) throw new Error(snap.error ?? "Failed Agent Space snapshot");
          const sourcePath = snap.outputPath ?? (snap.data as { path?: string } | undefined)?.path;
          if (sourcePath && existsSync(sourcePath)) {
            copyFileSync(sourcePath, destPath);
            artifacts.push(destPath);
          } else if (sourcePath) {
            artifacts.push(sourcePath);
          }
          stepResults.push({
            index,
            kind: step.kind,
            status: "passed",
            detail: fileName,
            artifactPath: existsSync(destPath) ? destPath : sourcePath,
            durationMs: now() - stepStart,
          });
        } else if (step.kind === "ocr") {
          const ocr = await client.act({ ...ref, kind: "ocr", target: { bundleId } });
          if (ocr.ok) {
            const text = extractOcrText(ocr.data);
            if (text) ocrChunks.push(text);
            stepResults.push({
              index,
              kind: step.kind,
              status: "passed",
              detail: `${text.length} chars via ocr`,
              durationMs: now() - stepStart,
            });
          } else {
            const inspected = await client.inspect({ ...ref, bundleId }).catch(() => ({ ok: false, data: undefined, error: undefined }));
            if (!inspected.ok) {
              throw new Error(ocr.error ?? inspected.error ?? "OCR and inspect failed");
            }
            const text = extractInspectText(inspected.data);
            if (text) ocrChunks.push(text);
            stepResults.push({
              index,
              kind: step.kind,
              status: "passed",
              detail: `${text.length} chars via ax inspect fallback`,
              durationMs: now() - stepStart,
            });
          }
        } else if (step.kind === "assert-text" || step.kind === "assert-absent") {
          const corpus = ocrChunks.join("\n");
          const haystack = step.caseSensitive ? corpus : corpus.toLowerCase();
          const needle = step.caseSensitive ? step.contains : step.contains.toLowerCase();
          const found = haystack.includes(needle);
          const ok = step.kind === "assert-text" ? found : !found;
          if (ok) {
            assertionsPassed += 1;
            stepResults.push({
              index,
              kind: step.kind,
              status: "passed",
              detail: step.kind === "assert-text" ? `Found "${step.contains}"` : `Confirmed absent "${step.contains}"`,
              durationMs: now() - stepStart,
            });
          } else {
            assertionsFailed += 1;
            stepResults.push({
              index,
              kind: step.kind,
              status: "failed",
              detail: step.kind === "assert-text"
                ? `Missing expected text "${step.contains}"`
                : `Found forbidden text "${step.contains}"`,
              durationMs: now() - stepStart,
            });
          }
        }
      } catch (error) {
        assertionsFailed += 1;
        stepResults.push({
          index,
          kind: step.kind,
          status: "failed",
          detail: (error as Error).message,
          durationMs: now() - stepStart,
        });
      }
    }
  } catch (error) {
    fatalError = (error as Error).message;
  } finally {
    if (screenId) {
      await client.layerClose({ ...ref, screenId }).catch(() => {});
    }
    const passed = !fatalError && assertionsFailed === 0;
    await client.driveRelease({
      ...ref,
      outcome: passed ? "done" : "failed",
      summary: fatalError ?? (passed ? `PASS (${assertionsPassed} assertions)` : `FAIL (${assertionsFailed} failures)`),
    }).catch(() => {});
  }

  const finishedAtMs = now();
  const ok = !fatalError && assertionsFailed === 0;
  const reportPath = join(outDir, "verify-report.json");
  const markdownPath = join(outDir, "VERIFY.md");

  const report: ComputerVerifyReport = {
    ok,
    verdict: ok ? "PASS" : "FAIL",
    title,
    bundleId,
    leaseId,
    screenId,
    outDir,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    assertionsPassed,
    assertionsFailed,
    artifacts,
    reportPath,
    markdownPath,
    steps: stepResults,
    ...(fatalError ? { error: fatalError } : {}),
  };

  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, renderVerifyMarkdown(report), "utf8");

  if (options.show) {
    const showPaths = [...artifacts.filter((p) => existsSync(p)), markdownPath];
    if (showPaths.length > 0) {
      const caption = `${report.verdict}: ${report.title} (${report.assertionsPassed} passed, ${report.assertionsFailed} failed in ${(report.durationMs / 1000).toFixed(1)}s on off-screen Agent Space).`;
      try {
        const showUrl = await publishShow({ context, paths: showPaths, title: `[${report.verdict}] ${report.title}`, caption });
        if (showUrl) {
          report.showUrl = showUrl;
          writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
        }
      } catch {
        // Show publication is best-effort; local report + screenshots are already durable.
      }
    }
  }

  return report;
}

export async function runComputerVerifyCommand(
  context: ScoutCommandContext,
  args: string[],
  client: ScoutComputerClient,
  deps?: ComputerVerifyDeps,
): Promise<void> {
  const { flags, expect, forbid, help } = parseVerifyArgs(args);
  if (help) {
    context.output.writeText(VERIFY_HELP);
    return;
  }

  const plan = buildPlanFromFlags(flags, expect, forbid, context.cwd, context.env);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = strOpt(flags.out) ?? join(context.cwd, ".openscout", "verify", stamp);

  const report = await runComputerVerify(
    context,
    client,
    plan,
    { outDir, show: Boolean(flags.show) },
    deps,
  );

  if (context.output.mode === "json") {
    context.output.writeValue(report, () => "");
  } else {
    const lines = [
      `${report.verdict}: ${report.title} (${(report.durationMs / 1000).toFixed(1)}s)`,
      `assertions: ${report.assertionsPassed} passed, ${report.assertionsFailed} failed`,
      `report: ${report.reportPath}`,
      ...(report.artifacts.length ? [`captures: ${report.artifacts.join(", ")}`] : []),
      ...(report.showUrl ? [`show: ${report.showUrl}`] : []),
    ];
    context.output.writeText(lines.join("\n"));
  }

  if (!report.ok) {
    throw new ScoutCliError(
      report.error ?? `Visual verification failed (${report.assertionsFailed} failed step${report.assertionsFailed === 1 ? "" : "s"})`,
    );
  }
}
