import { describe, expect, test } from "bun:test";
import {
  cleanInlineStatus,
  isConciseInlineMode,
  phaseTone,
  pickConciseStatus,
} from "./flight-tail-inline.ts";

describe("flight-tail concise inline helpers", () => {
  test("stays concise in inline mode and expands in fullscreen or when toggled", () => {
    expect(isConciseInlineMode(false, "inline")).toBe(true);
    expect(isConciseInlineMode(false, "pip")).toBe(true);
    expect(isConciseInlineMode(true, "inline")).toBe(false);
    expect(isConciseInlineMode(false, "fullscreen")).toBe(false);
  });

  test("cleans broker steer acknowledgement boilerplate without altering real summaries", () => {
    expect(
      cleanInlineStatus(
        "alias project-spinoza-40 → session-mxuntilv-iuf8jd (design-session-queue-opus, claude) acknowledged via steer.",
        "running",
      ),
    ).toBe("Delivered to session");

    expect(cleanInlineStatus("Refreshed Session details rail in Studio.", "completed")).toBe(
      "Refreshed Session details rail in Studio.",
    );
  });

  test("picks highest-signal status line for waiting, failed, active tool step, and completed work", () => {
    expect(
      pickConciseStatus({
        phase: "waiting",
        answer: null,
        error: null,
        waitingOn: "Approve git push in scout-apps",
        events: [{ ts: 100, summary: "git status" }],
      }),
    ).toEqual({
      tone: "need",
      summary: "Waiting on input",
      detail: "Approve git push in scout-apps",
      latestTs: 100,
    });

    expect(
      pickConciseStatus({
        phase: "running",
        answer: "alias project-spinoza-40 → session-mxuntilv-iuf8jd (design-session-queue-opus, claude) acknowledged via steer.",
        error: null,
        waitingOn: null,
        events: [
          { ts: 100, summary: "Edit packages/web/client/studies/session-details/opus-rail.tsx" },
          { ts: 200, summary: "alias project-spinoza-40 → session-mxuntilv-iuf8jd (design-session-queue-opus, claude) acknowledged via steer." },
        ],
      }),
    ).toEqual({
      tone: "work",
      summary: "Edit packages/web/client/studies/session-details/opus-rail.tsx",
      detail: null,
      latestTs: 100,
    });

    expect(
      pickConciseStatus({
        phase: "failed",
        answer: null,
        error: "Typecheck failed in SessionObserve.tsx",
        waitingOn: null,
        events: [],
      }),
    ).toEqual({
      tone: "bad",
      summary: "Typecheck failed in SessionObserve.tsx",
      detail: null,
      latestTs: undefined,
    });

    expect(phaseTone("completed")).toBe("done");
    expect(phaseTone("cancelled")).toBe("off");
  });
});
