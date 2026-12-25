import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import shared from "../plugins/shared/manifest.json";
import review from "../plugins/directory/review.json";

// Build into a new directory to exclude stale files, hooks and other servers.
if (!process.argv[2]) throw Error("Pass a new output directory for the Scout directory package.");
const out = resolve(process.argv[2]);
mkdirSync(out);
const source = resolve(import.meta.dir, "../plugins/directory");
for (const folder of ["skills/get-started", "server/mcp-apps"]) mkdirSync(resolve(out, folder), { recursive: true });
for (const file of ["skills/get-started/SKILL.md", "mcp.json"]) copyFileSync(resolve(source, file), resolve(out, file));
const { id: name, version, author, repository, license, keywords } = shared;
const homepage = `${shared.homepage}/codex`;
mkdirSync(resolve(out, "assets"));
copyFileSync(resolve(source, "../codex/assets/logo.svg"), resolve(out, "assets/logo.svg"));
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name, version, author, homepage, repository, license, keywords,
  description: "Review plans, inspect coding sessions and coordinate local tasks with Scout.",
  extensions: {
    "com.openai": {
      interface: {
        ...shared.codex, developerName: author.name, websiteURL: homepage,
        shortDescription: "See which sessions need you",
        logo: "./assets/logo.svg", composerIcon: "./assets/logo.svg",
        supportURL: new URL("/contact", homepage).href,
        privacyPolicyURL: new URL("/privacy", homepage).href,
        longDescription: "Review a plan in Canvas, see which sessions need attention in Radar, peek at a session without interrupting it, and claim ready work on a shared Scout board. Requires Bun 1.4.4 or newer. Session and task tools require a compatible local Scout runtime. Session details can enter the conversation. Board changes persist.",
      },
      onboardingSkill: "./skills/get-started/SKILL.md",
      review,
    },
  },
};
writeFileSync(resolve(out, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
for (const file of ["board.html", "radar.html", "show-preview.html"]) {
  copyFileSync(resolve(import.meta.dir, "../packages/cli/src/mcp/apps/html", file), resolve(out, "server/mcp-apps", file));
}
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "../packages/cli/src/mcp/directory-server.ts")],
  target: "bun", format: "esm", minify: true,
  outdir: resolve(out, "server"), naming: "index.js",
});
if (!result.success) throw new AggregateError(result.logs, "Failed to bundle the Scout directory server");
