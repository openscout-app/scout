import { describe, expect, test } from "bun:test";

import { ExecuteOperationError, ExecuteRegistry } from "./execute-operations.js";
import { createSessionShareExecuteOperations } from "./execute-session-share-operations.js";

const agentContext = { actorId: "claude.main", operator: false };
const operatorContext = { actorId: "arach", operator: true };

function makeHarness(handler: (body: Record<string, unknown>, headers: Headers) => Response | Promise<Response>) {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = new Headers(init?.headers);
    calls.push({ url, body, auth: headers.get("authorization") });
    return handler(body, headers);
  }) as unknown as typeof fetch;

  const registry = new ExecuteRegistry(
    createSessionShareExecuteOperations({
      env: { OPENSCOUT_WEB_PORT: "43199" },
      fetch: fetchMock,
      readToken: () => "tok-local-123",
    }),
  );
  return { registry, calls };
}

describe("session.share execute operations", () => {
  test("catalog lists all four session.share operations with correct access levels", () => {
    const { registry } = makeHarness(() => Response.json({ active: false }));
    const catalog = registry.catalog();
    const byOp = Object.fromEntries(catalog.operations.map((entry) => [entry.op, entry]));
    expect(Object.keys(byOp).sort()).toEqual([
      "session.share.decide",
      "session.share.questions",
      "session.share.start",
      "session.share.stop",
    ]);
    expect(byOp["session.share.start"]?.access).toBe("agent");
    expect(byOp["session.share.stop"]?.access).toBe("agent");
    expect(byOp["session.share.questions"]?.access).toBe("agent");
    expect(byOp["session.share.decide"]?.access).toBe("operator");
  });

  test("dryRun previews exact access tier and capabilities without calling the app", async () => {
    const { registry, calls } = makeHarness(() => Response.json({ active: true }));
    const preview = await registry.run(
      {
        op: "session.share.start",
        dryRun: true,
        args: {
          sessionId: "sess-123",
          accessTier: "link",
          allowGuestQuestions: true,
          title: "Juniper 1.4 review",
        },
      },
      agentContext,
    );
    expect(calls).toHaveLength(0);
    expect(preview).toEqual({
      ok: true,
      op: "session.share.start",
      dryRun: true,
      preview: {
        action: "start",
        sessionId: "sess-123",
        accessTier: "link",
        includeEarlier: false,
        allowGuestQuestions: true,
        title: "Juniper 1.4 review",
        capabilities: ["view", "ask_host"],
      },
    });
  });

  test("validates accessTier and recipientEmail combinations", async () => {
    const { registry } = makeHarness(() => Response.json({ active: true }));
    await expect(
      registry.run(
        { op: "session.share.start", args: { sessionId: "sess-1", accessTier: "signin_only" } },
        agentContext,
      ),
    ).rejects.toThrow("signin_only requires recipientEmail");

    await expect(
      registry.run(
        {
          op: "session.share.start",
          args: { sessionId: "sess-1", accessTier: "link", recipientEmail: "leo@example.com" },
        },
        agentContext,
      ),
    ).rejects.toThrow("link tier does not take recipientEmail");
  });

  test("start, questions toggle, and stop forward cleanly to local /api/team/session with bearer auth", async () => {
    const { registry, calls } = makeHarness((body) => {
      if (body.action === "start") {
        return Response.json({
          active: true,
          spaceId: "rm_abc",
          accessTier: body.signInOnly ? "signin_only" : body.linkOnly && !body.requireSignIn ? "link" : "link_signin",
          inviteUrl: "https://openscout.app/shared/v1/rooms/rm_abc/join?invite=osri_demo",
          allowGuestQuestions: body.allowGuestQuestions === true,
        });
      }
      if (body.action === "setGuestQuestions") {
        return Response.json({ active: true, spaceId: "rm_abc", allowGuestQuestions: body.allowGuestQuestions });
      }
      return Response.json({ active: false });
    });

    const started = await registry.run(
      {
        op: "session.share.start",
        args: {
          sessionId: "sess-42",
          accessTier: "link",
          allowGuestQuestions: true,
          includeEarlier: true,
          title: "Launch review",
        },
      },
      agentContext,
    );
    expect(started).toMatchObject({
      ok: true,
      dryRun: false,
      result: {
        active: true,
        spaceId: "rm_abc",
        accessTier: "link",
        allowGuestQuestions: true,
      },
    });
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:43199/api/team/session",
      auth: "Bearer tok-local-123",
      body: {
        sessionId: "sess-42",
        action: "start",
        linkOnly: true,
        includeEarlier: true,
        allowGuestQuestions: true,
        title: "Launch review",
      },
    });

    await registry.run(
      { op: "session.share.questions", args: { sessionId: "sess-42", allow: false } },
      agentContext,
    );
    expect(calls[1]?.body).toEqual({
      sessionId: "sess-42",
      action: "setGuestQuestions",
      allowGuestQuestions: false,
    });

    await registry.run({ op: "session.share.stop", args: { sessionId: "sess-42" } }, agentContext);
    expect(calls[2]?.body).toEqual({ sessionId: "sess-42", action: "stop" });
  });

  test("session.share.decide refuses non-operator agents and works for the operator", async () => {
    const { registry, calls } = makeHarness((body) =>
      Response.json({ active: true, guestQuestions: [{ questionId: body.questionId, status: "forwarded" }] }),
    );

    await expect(
      registry.run(
        {
          op: "session.share.decide",
          args: { sessionId: "sess-42", questionId: "gq_1", decision: "forward" },
        },
        agentContext,
      ),
    ).rejects.toMatchObject({ code: "operator_required", status: 403 } satisfies Partial<ExecuteOperationError>);
    expect(calls).toHaveLength(0);

    const forwarded = await registry.run(
      {
        op: "session.share.decide",
        args: { sessionId: "sess-42", questionId: "gq_1", decision: "forward" },
      },
      operatorContext,
    );
    expect(forwarded).toMatchObject({ ok: true, dryRun: false });
    expect(calls[0]?.body).toEqual({
      sessionId: "sess-42",
      questionId: "gq_1",
      action: "forwardQuestion",
    });
  });
});
