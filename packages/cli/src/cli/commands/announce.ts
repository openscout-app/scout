import { parseArgs } from "node:util";
import { announcementInput } from "@openscout/runtime/client";
import { sendAnnouncement } from "../../lib/announce.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const USAGE = 'Usage: scout announce "<text>" [--cue chime|done|attention|warn|none] [--priority normal|urgent] [--source <name>] [--voice <id>] [--json]';

export async function runAnnounceCommand(context: ScoutCommandContext, args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(USAGE);
    return;
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      cue: { type: "string" }, priority: { type: "string" }, source: { type: "string" },
      voice: { type: "string" }, json: { type: "boolean" },
    },
  });
  if (positionals.length !== 1) throw new ScoutCliError(USAGE);
  const { voice, json, ...options } = values;
  const parsed = announcementInput.safeParse({ text: positionals[0], ...options, voiceId: voice });
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ScoutCliError(`${issue.path.join(".")}: ${issue.message}\n${USAGE}`);
  }
  const result = await sendAnnouncement(context.env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl(), parsed.data);
  if (json || context.output.mode === "json") context.stdout(JSON.stringify(result));
  else context.output.writeText(`Announcement: ${result.status}${result.detail ? " — " + result.detail.replace(/\s+/g, " ") : ""}`);
}
