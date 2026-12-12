import { expect, test } from "bun:test";
import { HubRecipient } from "./mailbox.js";

test("idle recipients never renew, concurrent reads share a lease, revocation stops delivery", async () => {
  let now = 1, revoked = false;
  const calls: string[] = [];
  const secret = "oshr_" + "1".repeat(64);
  const access = "osha_" + "2".repeat(64);
  const client = new HubRecipient(secret, async (url, init) => {
    const path = url.split("/").pop()!;
    calls.push(path);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + (path === "renew" ? secret : access));
    if (revoked) return new Response("denied", { status: 401 });
    if (path === "ack") expect(init.body).toBe('{"id":"one"}');
    return Response.json(path === "renew" ? { access, expires: now + 900_000 } : { events: [] });
  }, () => now);
  expect(calls).toEqual([]);
  await Promise.all([client.pending(), client.pending()]);
  now += 899_999;
  await client.acknowledge("one");
  now += 5 * 86400_000;
  expect(calls).toEqual(["renew", "pending", "pending", "ack"]);
  await client.pending();
  revoked = true;
  await expect(client.pending()).rejects.toThrow("401");
  await expect(client.pending()).rejects.toThrow("401");
  expect(calls.slice(4)).toEqual(["renew", "pending", "pending", "renew"]);
});
