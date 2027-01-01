import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import type { HostInventory, HostInventoryReader } from "./host-inventory/index.js";

const path = "/v1/host/inventory";
const inventory = { schema: "scout.host.inventory/v2", observedAt: 7, verdict: "ok", facets: {}, findings: [] } as unknown as HostInventory;

class Reply extends EventEmitter {
  status = 0; headers: Record<string, string> = {}; body = ""; writableEnded = false;
  writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; }
  end(body = "") { this.body += body; this.writableEnded = true; }
}

async function get(hostInventory: HostInventoryReader | undefined, request: { transportContext?: unknown; headers?: Record<string, string> }, query = "") {
  const route = createBrokerHttpRouter({
    brokerService: {}, host: "local", port: 1, nodeId: "node-test", runtime: {}, hostInventory,
  } as unknown as BrokerHttpRouterDeps);
  const reply = new Reply();
  await route(Object.assign(new EventEmitter(), { method: "GET", url: path + query, headers: {}, resume() {}, destroy() {}, ...request }) as never, reply as never);
  return { status: reply.status, headers: reply.headers, body: JSON.parse(reply.body) };
}

test("serves the inventory as it is, uncached, to callers on this machine", async () => {
  for (const transport of ["loopback", "unix-socket"]) {
    const reply = await get(async () => inventory, { transportContext: { transport } });
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.body).toEqual(inventory);
  }
});

test("a cold projection reports unknown, then wait joins that inspection without bypassing local access", async () => {
  let calls = 0;
  const { createHostInventoryReader } = await import("./host-inventory/reader.js");
  const read = createHostInventoryReader(async () => { calls++; return inventory; });
  const request = { transportContext: { transport: "loopback" } };
  expect((await get(read, {}, "?projection=1")).status).toBe(403);
  expect(calls).toBe(0);
  expect((await get(read, request, "?projection=1")).body).toEqual({ observedAt: null, stale: true, refreshing: true });
  expect((await get(read, request, "?wait=1")).body).toEqual(inventory);
  expect((await get(read, request, "?projection=1")).body).toEqual(inventory);
  expect(calls).toBe(1);
});

test("refuses everyone else before any probe runs", async () => {
  let reads = 0;
  const read = async () => { reads += 1; return inventory; };
  const loopback = { transport: "loopback" };
  for (const request of [
    {},
    { transportContext: { transport: "remote" } },
    { transportContext: { ...loopback, guest: { id: "guest" } } },
    { transportContext: { ...loopback, scoped: { id: "scoped" } } },
    { transportContext: loopback, headers: { origin: "https://example.test" } },
    { transportContext: loopback, headers: { "x-openscout-forwarded-node-id": "peer" } },
  ]) {
    expect((await get(read, request)).status).toBe(403);
  }
  expect(reads).toBe(0);
});

test("a host without the reader, or a failed read, answers 503", async () => {
  const transportContext = { transport: "loopback" };
  for (const read of [undefined, async () => { throw new Error("/private/path"); }]) {
    expect(await get(read, { transportContext })).toMatchObject({ status: 503, body: { error: "host_inventory_unavailable" } });
  }
});
