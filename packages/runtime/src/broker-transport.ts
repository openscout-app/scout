/** Only the local control origin is eligible for automatic socket selection. */
export function isLocalBrokerOrigin(url: URL): boolean {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
}

/** Explicit loopback listeners on other ports are independent endpoints (e.g. test servers). */
export function requireBrokerNetworkTransport(url: URL): void {
  if (url.protocol === "https:" && !url.username && !url.password) return;
  if (isLocalBrokerOrigin(url)) return;
  throw new Error("Remote Scout brokers require HTTPS");
}

/** For Bun daemon components consuming the broker through a fetch interface. */
export function localBrokerFetch(socketPath: string): typeof fetch {
  if (!socketPath?.trim() || typeof Bun === "undefined") throw new Error("Scout requires a Unix socket transport");
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const options = { ...init, unix: socketPath, redirect: "error" as const };
    return fetch(input, options);
  };
  return Object.assign(send, { preconnect: fetch.preconnect }) as typeof fetch;
}
