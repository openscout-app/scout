import { required } from "../lib/shared/errors.ts";
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  CANONICAL_REMOTE_MCP_URL,
  CANONICAL_REMOTE_TRANSPORT,
  CANONICAL_STDIO_MCP_NAME,
  CANONICAL_STDIO_PACKAGE,
  HOSTED_CHAT_MCP_URL,
  SHIPPED_RELEASE_BASELINE,
  checkMcpInstall,
  checkReleaseVersionLockstep,
  evaluateShippedProfileCompatibility,
  runCheckMcpInstallCli,
  validateGeneratedPluginConfigs,
  validateRegistryServerDescriptor,
} from "../../../../scripts/check-mcp-install.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function readRepoJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO_ROOT, relativePath), "utf8")) as Record<string, unknown>;
}

function cloneServerAndPkg() {
  return {
    server: readRepoJson("packages/cli/server.json"),
    pkg: readRepoJson("packages/cli/package.json"),
  };
}

const FIXTURE_FILES = [
  "package.json",
  "packages/agent-sessions/package.json",
  "packages/cli/package.json",
  "packages/protocol/package.json",
  "packages/runtime/package.json",
  "packages/session-trace/package.json",
  "packages/pairing/package.json",
  "packages/cli/src/lib/shared/product.ts",
  "packages/cli/server.json",
  "docs.json",
  "bun.lock",
  "plugins/shared/manifest.json",
  "plugins/manifest.index.json",
  "plugins/antigravity/mcp_config.json",
  "plugins/claude-code/.mcp.json",
  "plugins/claude-desktop/claude_desktop_config.json",
  "plugins/claude-desktop/manifest.json",
  "plugins/t3-code/settings.json",
  "plugins/cursor/mcp.json",
  "plugins/codex/.mcp.json",
  "plugins/codex/config.toml",
  "plugins/opencode/opencode.json",
  "plugins/hermes/config.yaml",
] as const;

function copyFixtureRepo(fixture: string): void {
  for (const rel of FIXTURE_FILES) {
    const dest = join(fixture, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest);
  }
}

function editJson(path: string, mutate: (value: { profiles: { cli: string }; mcpServers: Record<string, { args?: string[]; env?: Record<string, string>; type?: string; url?: string }> }) => void): void {
  const value = JSON.parse(readFileSync(path, "utf8"));
  mutate(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
}

test("packages/cli/server.json preserves stdio launcher and declares candidate Streamable HTTP remote", () => {
  const { server, pkg } = cloneServerAndPkg();
  const result = validateRegistryServerDescriptor(server, pkg, { defaultCurrentDirectory: REPO_ROOT });

  expect(result.ok).toBe(true);
  expect(result.errors).toEqual([]);
  expect(result.name).toBe(CANONICAL_STDIO_MCP_NAME);
  expect(result.version).toBe(pkg.version as string);
  expect(result.stdioLauncher).toBe(`bunx ${CANONICAL_STDIO_PACKAGE}@${pkg.version as string} mcp`);
  expect(result.stdioArgv).toEqual(["mcp"]);
  expect(result.postMcpArgs).toEqual([]);
  expect(result.resolvedProfile).toBe("default");
  expect(result.remoteTransport).toBe(CANONICAL_REMOTE_TRANSPORT);
  expect(result.remoteUrl).toBe(CANONICAL_REMOTE_MCP_URL);
  expect(result.remoteAuth).toBe("oauth");
  expect(result.remotePublicationStatus).toBe("candidate_unpublished");
});

test("offline check passes on current checkout and reports shipped 0.8.4 drift separately", async () => {
  const report = await checkMcpInstall({ repoRoot: REPO_ROOT });

  expect(report.ok).toBe(true);
  expect(report.checkout.ok).toBe(true);
  expect(report.checkout.errors).toEqual([]);
  expect(report.checkout.releaseLockstep.ok).toBe(true);
  expect(report.checkout.packageIdentity.ok).toBe(true);
  expect(report.checkout.registry.ok).toBe(true);
  expect(report.checkout.plugins.ok).toBe(true);
  expect(report.checkout.plugins.hostedChatUrl).toBe(HOSTED_CHAT_MCP_URL);
  expect(report.checkout.plugins.entries.length).toBe(10);
  expect(report.checkout.defaultToolCount).toBe(83);
  expect(report.checkout.uiResourceCount).toBe(11);

  // Shipped compatibility stays separate and never claims unpublished options are live.
  expect(report.shipped.mode).toBe("baseline");
  expect(report.shipped.version).toBe("0.8.4");
  expect(report.shipped.defaultToolCount).toBe(71);
  expect(report.shipped.uiResourceCount).toBe(7);
  expect(report.shipped.registrySnapshotTransports).toEqual(["stdio"]);
  expect(report.shipped.remoteCandidatePublished).toBe(false);

  const byProfile = new Map(report.shipped.profileCompatibility.map((entry) => [entry.profile, entry]));
  expect(byProfile.get("default")).toMatchObject({ checkoutAccepted: true, shippedCompatible: true });
  expect(byProfile.get("default,chat,routing,operator")).toMatchObject({
    checkoutAccepted: true,
    shippedCompatible: true,
  });
  expect(byProfile.get("coordination")).toMatchObject({
    checkoutAccepted: true,
    shippedCompatible: false,
    unsupportedOnShipped: ["coordination"],
  });
  expect(byProfile.get("default,chat,routing,operator,apps,tasks")).toMatchObject({
    checkoutAccepted: true,
    shippedCompatible: false,
    unsupportedOnShipped: ["tasks"],
  });
  expect(byProfile.get("default,chat,routing,operator,tasks")).toMatchObject({
    checkoutAccepted: true,
    shippedCompatible: false,
    unsupportedOnShipped: ["tasks"],
  });
  expect(report.shipped.incompatibilities.length).toBeGreaterThanOrEqual(3);
});

test("rejects Hosted Chat substituted as the remote gateway and wrong remote URLs/transports", () => {
  const { server, pkg } = cloneServerAndPkg();

  const chatSubstituted = structuredClone(server);
  chatSubstituted.remotes = [{ type: "streamable-http", url: HOSTED_CHAT_MCP_URL }];
  const chatResult = validateRegistryServerDescriptor(chatSubstituted, pkg);
  expect(chatResult.ok).toBe(false);
  expect(chatResult.errors.some((error) => error.includes("Hosted Chat"))).toBe(true);

  const wrongTransport = structuredClone(server);
  wrongTransport.remotes = [{ type: "sse", url: CANONICAL_REMOTE_MCP_URL }];
  const transportResult = validateRegistryServerDescriptor(wrongTransport, pkg);
  expect(transportResult.ok).toBe(false);
  expect(transportResult.errors.some((error) => error.includes("streamable-http"))).toBe(true);

  const wrongPath = structuredClone(server);
  wrongPath.remotes = [{ type: "streamable-http", url: `${CANONICAL_REMOTE_MCP_URL}/mcp` }];
  expect(validateRegistryServerDescriptor(wrongPath, pkg).ok).toBe(false);

  const nonHttps = structuredClone(server);
  nonHttps.remotes = [{ type: "streamable-http", url: "http://mcp.openscout.app" }];
  expect(validateRegistryServerDescriptor(nonHttps, pkg).ok).toBe(false);

  const localFieldsOnRemote = structuredClone(server);
  localFieldsOnRemote.remotes = [
    { type: "streamable-http", url: CANONICAL_REMOTE_MCP_URL, identifier: "@openscout/scout" },
  ];
  const localFieldResult = validateRegistryServerDescriptor(localFieldsOnRemote, pkg);
  expect(localFieldResult.ok).toBe(false);
  expect(localFieldResult.errors.some((error) => error.includes("OAuth"))).toBe(true);

  const missingRemotes = structuredClone(server);
  delete missingRemotes.remotes;
  expect(validateRegistryServerDescriptor(missingRemotes, pkg).ok).toBe(false);
});

test("rejects wrong package identity, wrong runtime/transport, reordered argv, unsupported profiles, and version drift", () => {
  const { server, pkg } = cloneServerAndPkg();

  const wrongName = structuredClone(server);
  wrongName.name = "io.github.other/scout";
  expect(validateRegistryServerDescriptor(wrongName, pkg).ok).toBe(false);

  const wrongPkg = structuredClone(server);
  (wrongPkg.packages as Array<Record<string, unknown>>)[0].identifier = "openscout";
  expect(validateRegistryServerDescriptor(wrongPkg, pkg).ok).toBe(false);

  const wrongRuntime = structuredClone(server);
  (wrongRuntime.packages as Array<Record<string, unknown>>)[0].runtimeHint = "npx";
  expect(validateRegistryServerDescriptor(wrongRuntime, pkg).ok).toBe(false);

  const wrongStdioTransport = structuredClone(server);
  (wrongStdioTransport.packages as Array<Record<string, unknown>>)[0].transport = { type: "sse" };
  expect(validateRegistryServerDescriptor(wrongStdioTransport, pkg).ok).toBe(false);

  const reorderedArgs = structuredClone(server);
  (reorderedArgs.packages as Array<Record<string, unknown>>)[0].packageArguments = [
    { type: "named", name: "--profile", value: "default" },
    { type: "positional", value: "mcp" },
  ];
  const reorderedResult = validateRegistryServerDescriptor(reorderedArgs, pkg);
  expect(reorderedResult.ok).toBe(false);
  expect(reorderedResult.errors.some((error) => error.includes('place positional "mcp" first'))).toBe(true);

  const unsupportedProfile = structuredClone(server);
  (unsupportedProfile.packages as Array<Record<string, unknown>>)[0].packageArguments = [
    { type: "positional", value: "mcp" },
    { type: "named", name: "--profile", value: "nonexistent-group" },
  ];
  const profileResult = validateRegistryServerDescriptor(unsupportedProfile, pkg);
  expect(profileResult.ok).toBe(false);
  expect(profileResult.errors.some((error) => error.includes("Invalid MCP profile"))).toBe(true);

  const unknownFlag = structuredClone(server);
  (unknownFlag.packages as Array<Record<string, unknown>>)[0].packageArguments = [
    { type: "positional", value: "mcp" },
    { type: "named", name: "--bogus-flag" },
  ];
  expect(validateRegistryServerDescriptor(unknownFlag, pkg).ok).toBe(false);

  const badEnvProfile = structuredClone(server);
  (badEnvProfile.packages as Array<Record<string, unknown>>)[0].environmentVariables = [
    { name: "OPENSCOUT_MCP_PROFILE", value: "full,git" },
  ];
  expect(validateRegistryServerDescriptor(badEnvProfile, pkg).ok).toBe(false);

  const versionMismatch = structuredClone(server);
  versionMismatch.version = "0.8.3";
  expect(validateRegistryServerDescriptor(versionMismatch, pkg).ok).toBe(false);

  const packageVersionMismatch = structuredClone(server);
  (packageVersionMismatch.packages as Array<Record<string, unknown>>)[0].version = "0.8.3";
  expect(validateRegistryServerDescriptor(packageVersionMismatch, pkg).ok).toBe(false);
});

test("shipped 0.8.4 compatibility evaluator distinguishes supported profiles from checkout-only additions", () => {
  expect(evaluateShippedProfileCompatibility("default").compatible).toBe(true);
  expect(evaluateShippedProfileCompatibility("default,chat,routing,operator").compatible).toBe(true);
  expect(evaluateShippedProfileCompatibility("default,chat,routing,operator,apps").compatible).toBe(true);
  expect(evaluateShippedProfileCompatibility("computer").compatible).toBe(true);
  expect(evaluateShippedProfileCompatibility("full").compatible).toBe(true);

  expect(evaluateShippedProfileCompatibility("coordination")).toMatchObject({
    compatible: false,
    unsupportedTokens: ["coordination"],
  });
  expect(evaluateShippedProfileCompatibility("default,chat,routing,operator,tasks")).toMatchObject({
    compatible: false,
    unsupportedTokens: ["tasks"],
  });
  expect(evaluateShippedProfileCompatibility("default,chat,routing,operator,apps,tasks")).toMatchObject({
    compatible: false,
    unsupportedTokens: ["tasks"],
  });
  expect(evaluateShippedProfileCompatibility("computer,git").compatible).toBe(false);
  expect(evaluateShippedProfileCompatibility("query")).toMatchObject({
    compatible: false,
    unsupportedTokens: ["query"],
  });
});

test("detects version drift and broken generated plugin configs in isolated temp fixtures", () => {
  const fixture = mkdtempSync(join(tmpdir(), "scout-mcp-install-fixture-"));
  try {
    copyFixtureRepo(fixture);

    expect(checkReleaseVersionLockstep(fixture).ok).toBe(true);
    expect(validateGeneratedPluginConfigs(fixture).ok).toBe(true);

    // Introduce docs.json version drift.
    const docsPath = join(fixture, "docs.json");
    const docs = JSON.parse(readFileSync(docsPath, "utf8")) as Record<string, unknown>;
    docs.version = "0.8.3";
    writeFileSync(docsPath, JSON.stringify(docs, null, 2));
    const lockstep = checkReleaseVersionLockstep(fixture);
    expect(lockstep.ok).toBe(false);
    expect(lockstep.errors.some((error) => error.includes("docs.json"))).toBe(true);

    // Introduce an unsupported profile and wrong hosted chat URL in generated plugin configs.
    const cursorPath = join(fixture, "plugins/cursor/mcp.json");
    const cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: { "scout-chat-hosted": { url: string }; "scout-local": { env: Record<string, string> } };
    };
    cursor.mcpServers["scout-chat-hosted"].url = CANONICAL_REMOTE_MCP_URL;
    cursor.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE = "default,bogus-profile";
    writeFileSync(cursorPath, JSON.stringify(cursor, null, 2));

    const pluginCheck = validateGeneratedPluginConfigs(fixture);
    expect(pluginCheck.ok).toBe(false);
    expect(pluginCheck.errors.some((error) => error.includes("hosted chat URL"))).toBe(true);
    expect(pluginCheck.errors.some((error) => error.includes("Invalid MCP profile"))).toBe(true);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("in-process CLI runner returns 0 for clean checkout, 1 for bad server.json candidate, and 1 for --strict-shipped", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const cleanCode = await runCheckMcpInstallCli(["--root", REPO_ROOT, "--json"], {
    writeOut: (text) => out.push(text),
    writeErr: (text) => err.push(text),
  });
  expect(cleanCode).toBe(0);
  expect(err).toEqual([]);
  const parsed = JSON.parse(out.join("\n"));
  expect(parsed.ok).toBe(true);
  expect(parsed.checkout.ok).toBe(true);
  expect(parsed.shipped.remoteCandidatePublished).toBe(false);

  const strictOut: string[] = [];
  const strictErr: string[] = [];
  const strictCode = await runCheckMcpInstallCli(["--root", REPO_ROOT, "--strict-shipped"], {
    writeOut: (text) => strictOut.push(text),
    writeErr: (text) => strictErr.push(text),
  });
  expect(strictCode).toBe(1);
  expect(strictErr.join("\n")).toContain("Strict shipped gate failed");

  const tempDir = mkdtempSync(join(tmpdir(), "scout-bad-server-"));
  try {
    const badPath = join(tempDir, "server.json");
    const { server } = cloneServerAndPkg();
    server.remotes = [{ type: "streamable-http", url: HOSTED_CHAT_MCP_URL }];
    writeFileSync(badPath, JSON.stringify(server, null, 2));

    const badErr: string[] = [];
    const badCode = await runCheckMcpInstallCli(["--root", REPO_ROOT, "--server-json", badPath], {
      writeOut: () => {},
      writeErr: (text) => badErr.push(text),
    });
    expect(badCode).toBe(1);
    expect(badErr.join("\n")).toContain("Hosted Chat");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

type Pkg = Record<string, unknown>;
const stdioPackage = (server: Record<string, unknown>) => (server.packages as Pkg[])[0];

const SERVER_FIXTURES: Array<{
  name: string;
  ok: boolean;
  shipped?: boolean;
  mutate: (server: Record<string, unknown>) => void;
  match?: RegExp;
}> = [
  { name: "canonical stdio + streamable-http remote", ok: true, mutate: () => {} },
  {
    name: "shipped-safe --profile flag",
    shipped: true,
    ok: true,
    mutate: (server) => {
      stdioPackage(server).packageArguments = [
        { type: "positional", value: "mcp" },
        { type: "named", name: "--profile", value: "default,chat,routing,operator" },
      ];
    },
  },
  {
    name: "shipped-safe profile via environment",
    shipped: true,
    ok: true,
    mutate: (server) => {
      stdioPackage(server).environmentVariables = [{ name: "OPENSCOUT_MCP_PROFILE", value: "default,apps" }];
    },
  },
  {
    name: "second package with another identifier",
    ok: false,
    mutate: (server) => {
      (server.packages as Pkg[]).push({ ...stdioPackage(server), identifier: "scout-mcp" });
    },
    match: /not the exact package "@openscout\/scout"/,
  },
  {
    name: "near-miss scoped identifier",
    ok: false,
    mutate: (server) => {
      stdioPackage(server).identifier = "@openscout/scout-cli";
    },
    match: /must include identifier "@openscout\/scout"/,
  },
  {
    name: "stdio package switched to an HTTP transport",
    ok: false,
    mutate: (server) => {
      stdioPackage(server).transport = { type: "streamable-http", url: HOSTED_CHAT_MCP_URL };
    },
    match: /transport\.type must be "stdio"/,
  },
  {
    name: "flag placed before the mcp subcommand",
    ok: false,
    mutate: (server) => {
      stdioPackage(server).packageArguments = [
        { type: "named", name: "--profile", value: "default" },
        { type: "positional", value: "mcp" },
      ];
    },
    match: /place positional "mcp" first/,
  },
  {
    name: "extra positional after mcp",
    ok: false,
    mutate: (server) => {
      stdioPackage(server).packageArguments = [
        { type: "positional", value: "mcp" },
        { type: "positional", value: "serve" },
      ];
    },
    match: /failed real CLI parser/,
  },
  {
    name: "pinned shipped launcher with checkout-only --profile tasks",
    shipped: true,
    ok: false,
    mutate: (server) => {
      stdioPackage(server).packageArguments = [
        { type: "positional", value: "mcp" },
        { type: "named", name: "--profile", value: "default,chat,routing,operator,tasks" },
      ];
    },
    match: /which that release rejects/,
  },
  {
    name: "pinned shipped launcher with checkout-only coordination profile via environment",
    shipped: true,
    ok: false,
    mutate: (server) => {
      stdioPackage(server).environmentVariables = [{ name: "OPENSCOUT_MCP_PROFILE", value: "coordination" }];
    },
    match: /which that release rejects/,
  },
  {
    name: "flag overrides a safe environment profile with a shipped-rejected one",
    shipped: true,
    ok: false,
    mutate: (server) => {
      stdioPackage(server).environmentVariables = [{ name: "OPENSCOUT_MCP_PROFILE", value: "default" }];
      stdioPackage(server).packageArguments = [
        { type: "positional", value: "mcp" },
        { type: "named", name: "--profile=coordination" },
      ];
    },
    match: /"coordination", which that release rejects/,
  },
  {
    name: "Hosted Chat added beside the gateway remote",
    ok: false,
    mutate: (server) => {
      (server.remotes as Pkg[]).push({ type: "streamable-http", url: HOSTED_CHAT_MCP_URL });
    },
    match: /must not substitute Hosted Chat/,
  },
  {
    name: "Hosted Chat host without the /mcp path",
    ok: false,
    mutate: (server) => {
      server.remotes = [{ type: "streamable-http", url: "https://CHAT.openscout.app" }];
    },
    match: /must not substitute Hosted Chat/,
  },
];

function shippedServerAndPkg() {
  const { server, pkg } = cloneServerAndPkg();
  // Set all three pins so a version mismatch cannot masquerade as a profile failure.
  const { version } = SHIPPED_RELEASE_BASELINE;
  server.version = version;
  stdioPackage(server).version = version;
  pkg.version = version;
  return { server, pkg };
}

for (const fixture of SERVER_FIXTURES) {
  test(`server.json install fixture: ${fixture.name} ${fixture.ok ? "passes" : "fails"}`, () => {
    const { server, pkg } = fixture.shipped ? shippedServerAndPkg() : cloneServerAndPkg();
    fixture.mutate(server);
    const result = validateRegistryServerDescriptor(server, pkg, { defaultCurrentDirectory: REPO_ROOT });
    if (fixture.ok) {
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    } else {
      expect(result.ok).toBe(false);
      expect(result.errors.join("\n")).toMatch(required(fixture.match, "fixture"));
    }
  });
}

test("the shipped-release profile gate applies only to the pinned shipped version", () => {
  const { server, pkg } = shippedServerAndPkg();
  stdioPackage(server).packageArguments = [
    { type: "positional", value: "mcp" },
    { type: "named", name: "--profile", value: "coordination" },
  ];
  const nextRelease = { ...SHIPPED_RELEASE_BASELINE, version: "0.0.0-not-this-release" };
  expect(validateRegistryServerDescriptor(server, pkg, { shippedBaseline: nextRelease }).ok).toBe(true);
  const incompatible = validateRegistryServerDescriptor(server, pkg);
  expect(incompatible.ok).toBe(false);
  expect(incompatible.errors).toHaveLength(1);
  expect(incompatible.errors[0]).toContain("which that release rejects");
});

const PLUGIN_FIXTURES: Array<{ name: string; mutate: (root: string) => void; match: RegExp }> = [
  {
    name: "stale --profile flag overriding the generated environment profile",
    mutate: (root) =>
      editJson(join(root, "plugins/cursor/mcp.json"), (config) => {
        config.mcpServers["scout-local"].args = ["mcp", "--profile", "default,chat,routing,operator"];
      }),
    match: /plugins\/cursor\/mcp\.json: effective profile "default,chat,routing,operator" .* is stale/,
  },
  {
    name: "stale environment profile in one generated config",
    mutate: (root) =>
      editJson(join(root, "plugins/claude-code/.mcp.json"), (config) => {
        required(config.mcpServers["scout-local"].env, "profile environment").OPENSCOUT_MCP_PROFILE = "default,chat,routing,operator,apps";
      }),
    match: /plugins\/claude-code\/\.mcp\.json: effective profile "default,chat,routing,operator,apps" .* is stale/,
  },
  {
    name: "generated index left behind its shared-manifest source",
    mutate: (root) =>
      editJson(join(root, "plugins/shared/manifest.json"), (manifest) => {
        manifest.profiles.cli = "default,chat,routing,operator";
      }),
    match: /target codex profile "default,chat,routing,operator,tasks" is stale/,
  },
  {
    name: "local launcher replaced by the Hosted Chat endpoint",
    mutate: (root) =>
      editJson(join(root, "plugins/claude-code/.mcp.json"), (config) => {
        config.mcpServers["scout-local"] = { type: "http", url: HOSTED_CHAT_MCP_URL };
      }),
    match: /plugins\/claude-code\/\.mcp\.json: local launcher command must be "scout"/,
  },
  {
    name: "local launcher with the subcommand after its flags",
    mutate: (root) =>
      editJson(join(root, "plugins/cursor/mcp.json"), (config) => {
        config.mcpServers["scout-local"].args = ["--profile", "default", "mcp"];
      }),
    match: /plugins\/cursor\/mcp\.json: local launcher args must begin with "mcp"/,
  },
];

for (const fixture of PLUGIN_FIXTURES) {
  test(`generated plugin install fixture: ${fixture.name} fails`, () => {
    const root = mkdtempSync(join(tmpdir(), "scout-mcp-plugin-fixture-"));
    try {
      copyFixtureRepo(root);
      expect(validateGeneratedPluginConfigs(root).errors).toEqual([]);
      fixture.mutate(root);
      const result = validateGeneratedPluginConfigs(root);
      expect(result.ok).toBe(false);
      expect(result.errors.join("\n")).toMatch(fixture.match);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
