import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAntigravitySubagentTopology } from "./subagent-topology.js";

describe("readAntigravitySubagentTopology", () => {
  test("extracts invoke_subagent and run_workflow relationships from Antigravity transcripts", () => {
    const root = mkdtempSync(join(tmpdir(), "openscout-agy-topology-"));
    try {
      const parentId = "11111111-2222-3333-4444-555555555555";
      const childA = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const childB = "99999999-8888-7777-6666-555555555555";
      const logsDir = join(root, "brain", parentId, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });

      const lines = [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<user_information>\nCommand Working Directory: /work/repo\n</user_information>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-13T18:00:00Z",
          model: "gemini-4-carbon-high",
          tool_calls: [
            { name: "view_file", args: { Path: "notes.md" } },
            {
              name: "invoke_subagent",
              args: {
                TypeName: JSON.stringify("self"),
                Role: JSON.stringify("Protocol Reviewer"),
                Prompt: JSON.stringify("Audit MCP client transport\nReturn findings"),
                Model: JSON.stringify("inherit"),
                Workspace: JSON.stringify("branch"),
              },
            },
            {
              name: "invoke_subagent",
              args: {
                TypeName: JSON.stringify("research"),
                Role: JSON.stringify("Board Explorer"),
                Prompt: JSON.stringify("Inspect switchboard contracts"),
                Model: JSON.stringify("flash"),
              },
            },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "File contents: notes" }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          content: `Subagent launched with conversationId: ${childA}`,
        }),
        JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "GENERIC",
          content: `Subagent launched with conversationId: ${childB}`,
        }),
        JSON.stringify({
          step_index: 5,
          source: "USER_IMPLICIT",
          type: "USER_INPUT",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${childA} content=Finished auditing MCP client transport.\n</SYSTEM_MESSAGE>`,
        }),
      ];

      writeFileSync(join(logsDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");

      const topology = readAntigravitySubagentTopology({
        brainRoot: join(root, "brain"),
        now: () => new Date("2026-12-13T19:00:00.000Z"),
      });

      expect(topology).not.toBeNull();
      expect(topology?.source).toBe("antigravity-subagents");
      expect(topology?.groups).toHaveLength(1);
      expect(topology?.groups[0]).toMatchObject({
        id: `antigravity-subagents:${parentId}`,
        kind: "subagents",
        providerMeta: {
          harness: "antigravity",
          parentSessionId: parentId,
          subagentCount: 2,
          cwd: "/work/repo",
        },
      });

      expect(topology?.agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "lead",
            externalSessionId: parentId,
            model: "gemini-4-carbon-high",
            status: "active",
          }),
          expect.objectContaining({
            role: "subagent",
            name: "Protocol Reviewer",
            type: "self",
            externalSessionId: childA,
            model: "gemini-4-carbon-high",
            status: "completed",
          }),
          expect.objectContaining({
            role: "subagent",
            name: "Board Explorer",
            type: "research",
            externalSessionId: childB,
            model: "flash",
            status: "running",
          }),
        ]),
      );

      expect(topology?.tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "Audit MCP client transport",
            state: "completed",
          }),
          expect.objectContaining({
            title: "Inspect switchboard contracts",
            state: "running",
          }),
        ]),
      );
      expect(topology?.relationships.filter((rel) => rel.kind === "spawned")).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
