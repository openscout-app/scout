// @openscout/core — Plugin-driven Registry for resolvers, providers, adapters, guards, and HTTP handlers.
// Zero hardcoded harness names, transport names, or surface names.

import type {
  DeliveryAdapter,
  DeliveryGuard,
  HarnessProvider,
  HttpRouteHandler,
  RegistryRegistrar,
  RuntimePlugin,
  SessionResolver,
} from "./types.js";

export class Registry implements RegistryRegistrar {
  private readonly resolvers: SessionResolver[] = [];
  private readonly providers = new Map<string, HarnessProvider>();
  private readonly adapters = new Map<string, DeliveryAdapter>();
  private readonly guards: DeliveryGuard[] = [];
  private readonly httpHandlers: HttpRouteHandler[] = [];
  private readonly plugins: RuntimePlugin[] = [];

  use(plugin: RuntimePlugin): this {
    if (this.plugins.some((p) => p.id === plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }
    this.plugins.push(plugin);
    plugin.register(this);
    return this;
  }

  registerResolver(resolver: SessionResolver): void {
    const idx = this.resolvers.findIndex((r) => r.id === resolver.id);
    if (idx >= 0) this.resolvers[idx] = resolver;
    else this.resolvers.push(resolver);
    this.resolvers.sort((a, b) => a.priority - b.priority);
  }

  registerProvider(provider: HarnessProvider): void {
    this.providers.set(provider.harness, provider);
  }

  registerAdapter(adapter: DeliveryAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  registerGuard(guard: DeliveryGuard): void {
    const idx = this.guards.findIndex((g) => g.id === guard.id);
    if (idx >= 0) this.guards[idx] = guard;
    else this.guards.push(guard);
    this.guards.sort((a, b) => a.priority - b.priority);
  }

  registerHttpHandler(handler: HttpRouteHandler): void {
    this.httpHandlers.push(handler);
  }

  getResolvers(): readonly SessionResolver[] {
    return this.resolvers;
  }

  getProvider(harness: string): HarnessProvider | undefined {
    return this.providers.get(harness);
  }

  getAllProviders(): readonly HarnessProvider[] {
    return [...this.providers.values()];
  }

  getAdapter(id: string): DeliveryAdapter | undefined {
    return this.adapters.get(id);
  }

  getAdaptersForHarness(harness: string): readonly DeliveryAdapter[] {
    return [...this.adapters.values()]
      .filter((a) => a.harness === harness || a.harness === "*")
      .sort((a, b) => a.priority - b.priority);
  }

  getAllAdapters(): readonly DeliveryAdapter[] {
    return [...this.adapters.values()].sort((a, b) => a.priority - b.priority);
  }

  getGuards(): readonly DeliveryGuard[] {
    return this.guards;
  }

  getHttpHandlers(): readonly HttpRouteHandler[] {
    return this.httpHandlers;
  }

  async shutdown(): Promise<void> {
    const errors: unknown[] = [];
    for (const adapter of this.adapters.values()) {
      if (adapter.shutdown) {
        try {
          await adapter.shutdown();
        } catch (err) {
          errors.push(err);
        }
      }
    }
    for (const plugin of [...this.plugins].reverse()) {
      if (plugin.shutdown) {
        try {
          await plugin.shutdown();
        } catch (err) {
          errors.push(err);
        }
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }
}
