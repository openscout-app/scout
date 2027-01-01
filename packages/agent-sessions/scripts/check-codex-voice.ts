// Compare only wire discriminants and required fields. Documentation,
// generated titles, order and optional additions do not affect playback.
import { deepStrictEqual } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Schema = {
  type?: string; $ref?: string; enum?: string[]; items?: Schema;
  required?: string[]; properties: Record<string, Schema>; oneOf: Schema[];
};

function shape(schema: Schema) {
  return Object.fromEntries((schema.required ?? []).filter(key => key !== "type").map(key => {
    const field = schema.properties[key]!;
    // The JSON exporter uses item_id where the wire uses itemId.
    const name = key.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase());
    return [name, field.$ref?.split("/").pop() ?? (field.items ? field.items.type + "[]" : field.type)];
  }));
}

function variants(schema: Schema) {
  return Object.fromEntries(schema.oneOf.map(branch => [branch.properties.type.enum![0], shape(branch)]));
}

const dir = await mkdtemp(join(tmpdir(), "codex-voice-schema-"));
try {
  const command = process.env.OPENSCOUT_CODEX_BIN || "codex";
  const proc = Bun.spawn([command, "app-server", "generate-json-schema", "--experimental", "--out", dir], {
    cwd: dir, env: { ...process.env, CODEX_HOME: dir }, stderr: "inherit", stdout: "ignore", timeout: 30_000,
  });
  if (await proc.exited !== 0) throw new Error("Codex experimental schema export failed");
  const schema = await Bun.file(join(dir, "ServerNotification.json")).json();
  const d: Record<string, Schema> = schema.definitions;
  const speech = { role: "ThreadRealtimeTranscriptRole", text: "string" };
  const input = { input: "string", inputItemId: "string", sourceEventIds: "string[]" };
  const thread = { threadId: "string" };
  const notifications = Object.fromEntries((schema.oneOf as Schema[]).flatMap(branch => {
    const method = branch.properties.method.enum![0]!;
    if (!method.startsWith("thread/realtime/item/") && !method.startsWith("thread/realtime/transcript/")) return [];
    return [[method, shape(d[branch.properties.params.$ref!.split("/").pop()!]!)]];
  }));
  deepStrictEqual({
    item: shape(d.ThreadRealtimeItem!), types: variants(d.ThreadRealtimeItem!),
    presentations: variants(d.ThreadRealtimeBemItemPresentation!),
    channels: shape(d.ThreadRealtimeFrameChannels!), speech: shape(d.ThreadRealtimeVoiceTranscript!),
    roles: d.ThreadRealtimeTranscriptRole!.enum?.sort(), notifications,
  }, {
    item: { id: "string", realtimeSessionId: "string" },
    types: {
      realtimeSessionStarted: {}, realtimeSessionClosed: { outcome: "ThreadRealtimeSessionOutcome" },
      transcriptSegment: speech, frame: { channels: "ThreadRealtimeFrameChannels" },
      bemItemPromoted: { turnId: "string", itemId: "string", presentation: "ThreadRealtimeBemItemPresentation" },
      turnInputAccepted: { ...input, turnId: "string", handoffId: "string", mode: "ThreadRealtimeHandoffMode" },
      sessionInputSaved: { ...input, reason: "ThreadRealtimeSessionInputReason" },
    },
    presentations: { wholeItem: {}, inlineMarkdown: {}, inlineVisualization: { index: "integer" } },
    channels: { voiceTranscript: "ThreadRealtimeVoiceTranscript" }, speech, roles: ["assistant", "user"],
    notifications: {
      "thread/realtime/item/started": { ...thread, item: "ThreadRealtimeItem" },
      "thread/realtime/item/completed": { ...thread, item: "ThreadRealtimeItem" },
      "thread/realtime/item/transcript/delta": { ...thread, itemId: "string", delta: "string" },
      "thread/realtime/transcript/delta": { ...thread, role: "string", delta: "string" },
      "thread/realtime/transcript/done": { ...thread, role: "string", text: "string" },
    },
  });
  console.log("Codex voice schema matches. Running synthetic replays.");
} catch (error) {
  console.error("Check the Codex voice adapter and replay fixtures against the installed schema.");
  throw error;
} finally {
  await rm(dir, { recursive: true, force: true });
}
