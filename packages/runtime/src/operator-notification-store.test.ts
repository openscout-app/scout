import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  ackOperatorNotification,
  buildSealedAgentNotificationForRecord,
  closeOperatorNotificationDb,
  createOperatorNotification,
  dispatchOperatorNotification,
  getOperatorNotification,
  listOperatorNotifications,
} from "./operator-notification-store.ts";
import { handleOperatorNotificationRoute } from "./broker-notifications-http.ts";
import type { MobilePushAlert } from "./mobile-push.ts";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.ts";

const tempRoots = new Set<string>();
const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;

function useTempControlHome(): string {
  const root = mkdtempSync(join(tmpdir(), "openscout-notify-store-"));
  tempRoots.add(root);
  process.env.OPENSCOUT_CONTROL_HOME = root;
  return root;
}

afterEach(() => {
  closeOperatorNotificationDb();
  if (originalControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
  else process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function fakeRequest(
  method: string,
  path: string,
  body?: unknown,
  options: {
    transportContext?: RuntimeHttpRequestLike["transportContext"] | null;
    headers?: RuntimeHttpRequestLike["headers"];
  } = {},
): RuntimeHttpRequestLike {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const stream = Readable.from(chunks) as unknown as RuntimeHttpRequestLike;
  const transportContext =
    options.transportContext === null
      ? undefined
      : (options.transportContext ?? { transport: "loopback" as const });
  Object.assign(stream, {
    method,
    url: path,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.headers ?? {}),
    },
    ...(transportContext !== undefined ? { transportContext } : {}),
  });
  return stream;
}

function fakeResponse() {
  let status = 200;
  let rawBody = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string | Uint8Array) {
      if (chunk) rawBody += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    },
  } as unknown as RuntimeHttpResponseLike;
  return {
    res,
    get status() { return status; },
    json<T = any>() { return JSON.parse(rawBody) as T; },
  };
}

describe("durable operator notifications", () => {
  test("persists arbitrary in-app targets and dedicated durable payload across reads and acks", () => {
    useTempControlHome();

    const created = createOperatorNotification({
      title: "Burst G2 review ready",
      body: "Proof grid and diff are ready to approve.",
      target: {
        destination: "swarm",
        swarmId: "burst-auth-v2",
        path: "/swarms/burst-auth-v2?view=mission&take=burst",
        project: "scout-platform",
        params: { lens: "proof" },
      },
      payload: {
        checksPassed: 271,
        diffFiles: ["BurstStage.tsx", "SwarmRail.tsx"],
        decisionRequired: true,
      },
      actions: ["Approve", { id: "hold", label: "Hold", style: "destructive" }],
      sender: { name: "Antigravity", agentId: "antigravity-orch" },
    });

    expect(created.id.startsWith("ntf-")).toBe(true);
    expect(created.status).toBe("unread");
    expect(created.target.destination).toBe("swarm");
    expect(created.target.swarmId).toBe("burst-auth-v2");
    expect(created.target.path).toBe("/swarms/burst-auth-v2?view=mission&take=burst");
    expect(created.target.notificationId).toBe(created.id);
    expect(created.payload).toEqual({
      checksPassed: 271,
      diffFiles: ["BurstStage.tsx", "SwarmRail.tsx"],
      decisionRequired: true,
    });
    expect(created.actions).toEqual([
      { id: "approve", label: "Approve" },
      { id: "hold", label: "Hold", style: "destructive" },
    ]);

    // Close and re-open DB to verify true durability.
    closeOperatorNotificationDb();
    const fetched = getOperatorNotification(created.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.payload).toEqual(created.payload);
    expect(fetched!.target).toEqual(created.target);

    const acted = ackOperatorNotification(created.id, { actionId: "approve", note: "Ship it" });
    expect(acted?.status).toBe("acted");
    expect(acted?.actedActionId).toBe("approve");
    expect(acted?.actedNote).toBe("Ship it");
    expect(acted?.readAt).toBeDefined();
    expect(acted?.actedAt).toBeDefined();
  });

  test("defaults target to inbox and seals full destination route into AgentNotification", () => {
    useTempControlHome();

    const inboxRecord = createOperatorNotification({
      title: "Quick heads up",
      body: "Waiting on your call.",
      payload: { topic: "release" },
    });
    expect(inboxRecord.target.destination).toBe("inbox");

    const sealed = buildSealedAgentNotificationForRecord(inboxRecord);
    expect(sealed.itemId).toBe(inboxRecord.id);
    expect(sealed.route?.destination).toBe("inbox");
    expect(sealed.route?.notificationId).toBe(inboxRecord.id);
    expect(sealed.view).toBe("text");
  });

  test("dispatches sealed push with destination metadata and stores delivery receipt", async () => {
    useTempControlHome();

    const captured: MobilePushAlert[] = [];
    const { notification, delivery } = await dispatchOperatorNotification(
      {
        title: "Show capture ready",
        body: "Tap to open the before/after visual diff.",
        target: {
          destination: "show",
          showId: "show-123",
          path: "/show/show-123",
        },
        payload: { artifactCount: 3 },
      },
      {
        broadcast: async (alert) => {
          captured.push(alert);
          return {
            attemptedCount: 1,
            deliveredCount: 1,
            skippedCount: 0,
            failedCount: 0,
            configMissing: false,
            failures: [],
          };
        },
      },
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]!.sound).toBe("default");
    expect(captured[0]!.urgency).toBe("interrupt");
    expect(captured[0]!.payload?.destination).toBe("show");
    expect(captured[0]!.payload?.showId).toBe("show-123");
    expect(captured[0]!.payload?.routePath).toBe("/show/show-123");
    expect(captured[0]!.payload?.notificationId).toBe(notification.id);
    expect(delivery.deliveredCount).toBe(1);
    expect(notification.delivery?.deliveredCount).toBe(1);
    expect(getOperatorNotification(notification.id)?.delivery?.deliveredCount).toBe(1);
  });

  test("rejects unsafe target.path values and invalid destinations", () => {
    useTempControlHome();
    expect(() =>
      createOperatorNotification({
        title: "Bad path",
        target: { destination: "route", path: "https://evil.example/x" },
      }),
    ).toThrow("target.path");

    expect(() =>
      createOperatorNotification({
        title: "Backslash path",
        target: { destination: "route", path: "/\\evil.com" },
      }),
    ).toThrow("target.path");

    expect(() =>
      createOperatorNotification({
        title: "Protocol-relative path",
        target: { destination: "route", path: "//evil.com" },
      }),
    ).toThrow("target.path");

    expect(() =>
      createOperatorNotification({
        title: "Missing path",
        target: { destination: "route" },
      }),
    ).toThrow("target.path is required");

    expect(() =>
      createOperatorNotification({
        title: "Unknown dest",
        target: { destination: "mars" as any },
      }),
    ).toThrow("unsupported notification destination");
  });

  test("HTTP routes handle POST /v1/notify, GET /v1/notifications, GET /:id, and POST /:id/ack", async () => {
    useTempControlHome();

    const postRes = fakeResponse();
    const handledPost = await handleOperatorNotificationRoute(
      fakeRequest("POST", "/v1/notify", {
        title: "HTTP notify test",
        body: "Pointing to session",
        target: { destination: "session", sessionId: "sess-99" },
        payload: { commit: "abc123" },
      }),
      postRes.res,
      new URL("http://127.0.0.1:43110/v1/notify"),
      {
        dispatch: (input) =>
          dispatchOperatorNotification(input, {
            broadcast: async () => ({
              attemptedCount: 1,
              deliveredCount: 1,
              skippedCount: 0,
              failedCount: 0,
              configMissing: false,
              failures: [],
            }),
          }),
      },
    );
    expect(handledPost).toBe(true);
    expect(postRes.status).toBe(200);
    const createdId = postRes.json().notification.id as string;

    const listRes = fakeResponse();
    await handleOperatorNotificationRoute(
      fakeRequest("GET", "/v1/notifications?destination=session"),
      listRes.res,
      new URL("http://127.0.0.1:43110/v1/notifications?destination=session"),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.json().notifications).toHaveLength(1);
    expect(listRes.json().notifications[0].id).toBe(createdId);

    const getRes = fakeResponse();
    await handleOperatorNotificationRoute(
      fakeRequest("GET", `/v1/notifications/${createdId}`),
      getRes.res,
      new URL(`http://127.0.0.1:43110/v1/notifications/${createdId}`),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.json().notification.payload).toEqual({ commit: "abc123" });

    const ackRes = fakeResponse();
    await handleOperatorNotificationRoute(
      fakeRequest("POST", `/v1/notifications/${createdId}/ack`, { status: "read" }),
      ackRes.res,
      new URL(`http://127.0.0.1:43110/v1/notifications/${createdId}/ack`),
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.json().notification.status).toBe("read");
    expect(listOperatorNotifications({ status: "unread" })).toHaveLength(0);
  });

  test("rejects POST /v1/notify and notification routes with 403 when transportContext is missing or remote", async () => {
    useTempControlHome();

    const missingCtxRes = fakeResponse();
    expect(
      await handleOperatorNotificationRoute(
        fakeRequest("POST", "/v1/notify", { title: "No transport context" }, { transportContext: null }),
        missingCtxRes.res,
        new URL("http://127.0.0.1:43110/v1/notify"),
      ),
    ).toBe(true);
    expect(missingCtxRes.status).toBe(403);
    expect(missingCtxRes.json().error).toBe("notification_local_only");

    const remotePostRes = fakeResponse();
    expect(
      await handleOperatorNotificationRoute(
        fakeRequest("POST", "/v1/notify", { title: "Remote post" }, { transportContext: { transport: "remote" } }),
        remotePostRes.res,
        new URL("http://127.0.0.1:43110/v1/notify"),
      ),
    ).toBe(true);
    expect(remotePostRes.status).toBe(403);
    expect(remotePostRes.json().error).toBe("notification_local_only");

    const missingListRes = fakeResponse();
    expect(
      await handleOperatorNotificationRoute(
        fakeRequest("GET", "/v1/notifications", undefined, { transportContext: null }),
        missingListRes.res,
        new URL("http://127.0.0.1:43110/v1/notifications"),
      ),
    ).toBe(true);
    expect(missingListRes.status).toBe(403);
    expect(missingListRes.json().error).toBe("notification_forbidden");
  });

  test("rejects browser Origin and forwarded-node headers with 403 and requires operator+peer for remote reads", async () => {
    useTempControlHome();

    for (const headers of [
      { origin: "https://evil.example" },
      { origin: "null" },
      { "x-openscout-forwarded-node-id": "peer-node-1" },
    ]) {
      const notifyRes = fakeResponse();
      expect(
        await handleOperatorNotificationRoute(
          fakeRequest("POST", "/v1/notify", { title: "CSRF push attempt" }, { headers }),
          notifyRes.res,
          new URL("http://127.0.0.1:43110/v1/notify"),
        ),
      ).toBe(true);
      expect(notifyRes.status).toBe(403);
      expect(notifyRes.json().error).toBe("notification_forbidden");

      const listRes = fakeResponse();
      expect(
        await handleOperatorNotificationRoute(
          fakeRequest("GET", "/v1/notifications", undefined, { headers }),
          listRes.res,
          new URL("http://127.0.0.1:43110/v1/notifications"),
        ),
      ).toBe(true);
      expect(listRes.status).toBe(403);
      expect(listRes.json().error).toBe("notification_forbidden");

      const ackRes = fakeResponse();
      expect(
        await handleOperatorNotificationRoute(
          fakeRequest("POST", "/v1/notifications/ntf-1/ack", { status: "read" }, { headers }),
          ackRes.res,
          new URL("http://127.0.0.1:43110/v1/notifications/ntf-1/ack"),
        ),
      ).toBe(true);
      expect(ackRes.status).toBe(403);
      expect(ackRes.json().error).toBe("notification_forbidden");
    }

    // Unauthenticated or partially authenticated remote requests to /v1/notifications must fail closed.
    for (const transportContext of [
      { transport: "remote" as const },
      { transport: "remote" as const, operator: true as const },
      { transport: "remote" as const, peer: { keyId: "peer-key-1", tier: "control" as const } },
    ]) {
      const remoteListRes = fakeResponse();
      expect(
        await handleOperatorNotificationRoute(
          fakeRequest("GET", "/v1/notifications", undefined, { transportContext }),
          remoteListRes.res,
          new URL("http://127.0.0.1:43110/v1/notifications"),
        ),
      ).toBe(true);
      expect(remoteListRes.status).toBe(403);
      expect(remoteListRes.json().error).toBe("notification_forbidden");
    }

    // Verified remote operator + peer is allowed to read /v1/notifications.
    const verifiedRemoteRes = fakeResponse();
    expect(
      await handleOperatorNotificationRoute(
        fakeRequest("GET", "/v1/notifications", undefined, {
          transportContext: {
            transport: "remote",
            operator: true,
            peer: { keyId: "peer-key-1", tier: "control" },
          },
        }),
        verifiedRemoteRes.res,
        new URL("http://127.0.0.1:43110/v1/notifications"),
      ),
    ).toBe(true);
    expect(verifiedRemoteRes.status).toBe(200);
    expect(verifiedRemoteRes.json().ok).toBe(true);
  });
});
