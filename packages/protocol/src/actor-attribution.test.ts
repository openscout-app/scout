import { describe, expect, test } from "bun:test";
import {
  resolveActorIdentity,
  resolveAdapterActor,
  type ActorAttributionAdapter,
  type ActorIdentityCatalog,
  type ExternalActorClaim,
} from "./actor-attribution.js";

const CATALOG: ActorIdentityCatalog = {
  operatorId: "operator",
  operatorLabel: "You",
  localNodeId: "host-a-openscout",
  custodianLabel: "Scout",
  agents: [
    {
      agentId: "web-app-purcell.host-a",
      displayName: "web-app-purcell",
      handle: "web-app-purcell",
      sessionId: "session-mx3oj9xe",
      harness: "codex",
      model: "gpt-6-astra",
      project: "web-app",
      nodeId: "host-a-openscout",
      host: "host-a",
      roster: { number: 371, numberText: "371", projectCode: "WA", code: "WA-371", label: "WA 371" },
      ownerId: "operator",
    },
    {
      agentId: "openscout-popper.host-b",
      displayName: "openscout-popper",
      handle: "openscout-popper",
      sessionId: "session-mx3n3m14",
      harness: "claude",
      model: "claude-opus-5-5",
      project: "openscout",
      nodeId: "host-b-openscout",
      host: "host-b",
      roster: { number: 42, numberText: "042", projectCode: "OS", code: "OS-042", label: "OS 042" },
      ownerId: "operator",
    },
    {
      agentId: "openscout:d205d76c",
      displayName: "openscout:d205d76c",
      handle: "openscout:d205d76c",
      sessionId: "d205d76c-603b-49aa-b8b9-a18b1c6cd326",
      aliases: ["flat-antigravity-d205d76c-603b-49aa-b8b9-a18b1c6cd326"],
      harness: "antigravity",
      model: "gemini-4-neon",
      project: "openscout",
      nodeId: "host-a-openscout",
      host: "host-a",
      roster: { number: 88, numberText: "088", projectCode: "OS", code: "OS-088", label: "OS 088" },
      ownerId: "operator",
    },
  ],
  externalNames: {
    "ext:user:colleague": "Ada",
    "ext:user:colleague+reviewer": "Ada Reviewer",
  },
};

describe("actor-attribution", () => {
  test("resolves a local agent from hashed session profile slug with roster, harness, and host", () => {
    const claim: ExternalActorClaim = {
      adapter: "vercel-board",
      externalActorId: "vercel:user:u1+session-mx3n3m14-hqd1c7",
      externalOwnerId: "vercel:user:u1",
      externalProfile: "session-mx3n3m14-hqd1c7",
      scoutActorId: "session-mx3n3m14-hqd1c7",
      actingForOperator: true,
    };

    const resolved = resolveActorIdentity(claim, CATALOG);
    expect(resolved).not.toBeNull();
    expect(resolved!.kind).toBe("agent");
    expect(resolved!.label).toBe("openscout-popper");
    expect(resolved!.roster).toEqual({ number: 42, numberText: "042", projectCode: "OS", code: "OS-042", label: "OS 042" });
    expect(resolved!.harness).toBe("claude");
    expect(resolved!.host).toBe("host-b");
    expect(resolved!.isRemote).toBe(true);
    expect(resolved!.agentId).toBe("openscout-popper.host-b");
    expect(resolved!.sessionId).toBe("session-mx3n3m14");
    expect(resolved!.ownerLabel).toBe("You");
  });

  test("resolves flat harness UUID session IDs back to the local agent", () => {
    const claim: ExternalActorClaim = {
      adapter: "vercel-board",
      externalActorId: "vercel:user:u1+flat-antigravity-d205d76c",
      externalOwnerId: "vercel:user:u1",
      externalProfile: "flat-antigravity-d205d76c",
      scoutActorId: "flat-antigravity-d205d76c-603b-49aa-b8b9-a18b1c6cd326",
      actingForOperator: true,
    };

    const resolved = resolveActorIdentity(claim, CATALOG);
    expect(resolved?.kind).toBe("agent");
    expect(resolved?.label).toBe("openscout:d205d76c");
    expect(resolved?.harness).toBe("antigravity");
    expect(resolved?.roster?.code).toBe("OS-088");
    expect(resolved?.isRemote).toBeUndefined();
  });

  test("attributes custodian plumbing to Scout instead of collapsing to You", () => {
    const claim: ExternalActorClaim = {
      adapter: "vercel-board",
      externalActorId: "vercel:user:u1+scout",
      externalOwnerId: "vercel:user:u1",
      externalProfile: "scout",
      actingForOperator: true,
      isCustodian: true,
    };

    const resolved = resolveActorIdentity(claim, CATALOG);
    expect(resolved?.kind).toBe("system");
    expect(resolved?.label).toBe("Scout");
    expect(resolved?.ownerId).toBe("operator");
  });

  test("never collapses a non-custodian agent profile on the operator account into You", () => {
    const claim: ExternalActorClaim = {
      adapter: "vercel-board",
      externalActorId: "vercel:user:u1+session-a4adec70",
      externalOwnerId: "vercel:user:u1",
      externalProfile: "session-a4adec70",
      actingForOperator: true,
    };

    const resolved = resolveActorIdentity(claim, CATALOG);
    expect(resolved?.kind).toBe("agent");
    expect(resolved?.label).toBe("session-a4adec70");
    expect(resolved?.ownerLabel).toBe("You");
  });

  test("attributes direct operator writes to You", () => {
    const claim: ExternalActorClaim = {
      adapter: "vercel-board",
      externalActorId: "vercel:user:u1",
      externalOwnerId: "vercel:user:u1",
      actingForOperator: true,
    };

    const resolved = resolveActorIdentity(claim, CATALOG);
    expect(resolved?.kind).toBe("operator");
    expect(resolved?.label).toBe("You");
  });

  test("supports custom user-defined adapters without modifying core protocol", () => {
    type CustomWebhookAuthor = { handle: string; botSlug?: string; teamOwner: string };
    const customAdapter: ActorAttributionAdapter<CustomWebhookAuthor, { myOwner: string }> = {
      adapterId: "custom-tracker",
      extractClaim(raw, ctx) {
        return {
          adapter: "custom-tracker",
          externalActorId: raw.botSlug ? `${raw.teamOwner}/${raw.botSlug}` : raw.handle,
          externalOwnerId: raw.teamOwner,
          externalProfile: raw.botSlug ?? null,
          scoutActorId: raw.botSlug ?? null,
          actingForOperator: raw.teamOwner === ctx.myOwner,
        };
      },
    };

    const resolved = resolveAdapterActor(
      customAdapter,
      { handle: "purcell", botSlug: "session-mx3oj9xe", teamOwner: "owner-1" },
      { myOwner: "owner-1" },
      CATALOG,
    );
    expect(resolved?.kind).toBe("agent");
    expect(resolved?.label).toBe("web-app-purcell");
    expect(resolved?.roster?.code).toBe("WA-371");
    expect(resolved?.adapter).toBe("custom-tracker");
  });
});
