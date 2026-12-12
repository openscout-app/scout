/** Scout-hosted delivery only. No polling, persistent token cache or automatic execution. */
export interface HubDelivery {
  id: string;
  source: string;
  topic: string;
  created: number;
  payload: Record<string, unknown>;
}

type Lease = { access: string; expires: number };
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export class HubRecipient {
  #renewing?: Promise<Lease>;
  #lease?: Lease;
  #secret: string;

  constructor(secret: string, private readonly send: Transport = fetch, private readonly now = Date.now) {
    if (!/^oshr_[a-f0-9]{64}$/.test(secret)) throw new Error("A Hub subscription credential is required.");
    this.#secret = secret;
  }

  async #request<T>(path: string, token: string, body?: object): Promise<T> {
    const response = await this.send("https://console.openscout.app/v1/hub/" + path, {
      method: path === "pending" ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      if (this.#lease?.access === token && [401, 403].includes(response.status)) this.#lease = undefined;
      throw new Error("Hub " + path + " failed (HTTP " + response.status + ").");
    }
    return await response.json() as T;
  }

  async #access() {
    if (this.#lease && this.#lease.expires > this.now()) return this.#lease.access;
    this.#renewing ??= this.#request<Lease>("renew", this.#secret).then(lease => {
      if (!/^osha_[a-f0-9]{64}$/.test(lease.access) || !Number.isFinite(lease.expires) || lease.expires <= this.now()) {
        throw new Error("Invalid Hub lease.");
      }
      this.#lease = lease;
      return lease;
    }).finally(() => { this.#renewing = undefined; });
    return (await this.#renewing).access;
  }

  async pending() {
    return this.#request<{ events: HubDelivery[] }>("pending", await this.#access());
  }

  async acknowledge(id: string) {
    if (!id.trim()) throw new Error("Missing Hub event ID.");
    return this.#request<{ acknowledged: number }>("ack", await this.#access(), { id });
  }
}
