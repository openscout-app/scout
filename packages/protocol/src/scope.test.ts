import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SCOPE_TAXONOMY,
  canonicalizeFacets,
  createScopeTaxonomy,
  deriveFacets,
  normalizePathFacet,
  normalizeRepoFacet,
  validateFacet,
} from "./scope-taxonomy.js";
import { matchScope, parseScope } from "./scope.js";

describe("scope-taxonomy", () => {
  test("validates built-in axes and gives crisp typo/alias suggestions", () => {
    expect(validateFacet("platform.ios")).toEqual({
      ok: true,
      canonical: "platform.ios",
      axis: "platform",
      segments: ["platform", "ios"],
    });

    const tsAlias = validateFacet("lang.ts");
    expect(tsAlias.ok).toBe(false);
    if (!tsAlias.ok) {
      expect(tsAlias.suggestion).toBe("lang.typescript");
    }

    const unknownAxis = validateFacet("platfrom.ios");
    expect(unknownAxis.ok).toBe(false);
    if (!unknownAxis.ok) {
      expect(unknownAxis.suggestion).toBe("platform.ios");
    }

    const iphoneAlias = validateFacet("platform.iphone");
    expect(iphoneAlias.ok).toBe(false);
    if (!iphoneAlias.ok) {
      expect(iphoneAlias.suggestion).toBe("platform.ios");
    }
  });

  test("architect can extend taxonomy declaratively with custom axes, enum values, and rules", () => {
    const custom = createScopeTaxonomy({
      axes: [
        {
          name: "client",
          kind: "enum",
          values: ["acme", "globex"],
          description: "Customer scope",
        },
      ],
      extendEnums: {
        platform: ["tvos"],
      },
      rules: [
        {
          id: "custom.acme-path",
          matchPath: "clients/acme/**",
          add: ["client.acme"],
        },
      ],
    });

    expect(validateFacet("client.acme", custom).ok).toBe(true);
    expect(validateFacet("client.unknown", custom).ok).toBe(false);
    expect(validateFacet("platform.tvos", custom).ok).toBe(true);

    const derived = deriveFacets(
      {
        repoSlug: "org/app",
        paths: ["clients/acme/ios/App.tsx"],
      },
      custom,
    );
    expect(derived).toContain("client.acme");
    expect(derived).toContain("lang.typescript");
  });

  test("does not blindly assign platform or lang to monorepo issues lacking paths/labels", () => {
    const issueFacets = deriveFacets({
      repoSlug: "example-org/monorepo",
      kind: "issue",
      labels: ["bug"],
      paths: [],
    });
    expect(issueFacets).toContain("repo.example-org.monorepo");
    expect(issueFacets).toContain("kind.bug");
    expect(issueFacets).not.toContain("platform.ios");
    expect(issueFacets).not.toContain("lang.typescript");

    const iosTsIssue = deriveFacets({
      repoSlug: "example-org/monorepo",
      kind: "issue",
      labels: ["bug", "platform:ios"],
      paths: ["apps/ios/src/App.tsx"],
    });
    expect(iosTsIssue).toContain("platform.ios");
    expect(iosTsIssue).toContain("lang.typescript");
    expect(iosTsIssue).toContain("kind.bug");
  });

  test("normalizes repo (preserving dots in repo name), dotfiles, and host .local cleanly", () => {
    expect(normalizeRepoFacet("https://github.com/Example-Org/Mobile-App.git")).toBe("repo.example-org.mobile-app");
    expect(normalizeRepoFacet("openscout-app/site.net")).toBe("repo.openscout-app.site-net");
    expect(normalizePathFacet("./apps/ios/src/App.tsx")).toBe("path.apps.ios.src.app_tsx");
    expect(normalizePathFacet(".github/workflows/ci.yml")).toBe("path._github.workflows.ci_yml");
    expect(normalizePathFacet(".agents/ios-ts-bugs/view/index.tsx")).toBe("path._agents.ios-ts-bugs.view.index_tsx");

    const dotfileFacets = deriveFacets({
      repoSlug: "openscout-app/site.net",
      hostId: "workstation.local",
      paths: [".github/workflows/ci.yml", ".agents/ios-ts-bugs/view/index.tsx"],
    });
    expect(dotfileFacets).toContain("repo.openscout-app.site-net");
    expect(dotfileFacets).toContain("host.workstation");
    expect(dotfileFacets).toContain("path._github.workflows.ci_yml");
    expect(dotfileFacets).toContain("path._agents.ios-ts-bugs.view.index_tsx");

    const canon = canonicalizeFacets(["platform.ios", "PLATFORM.IOS", "badaxis.foo"]);
    expect(canon.facets).toEqual(["platform.ios"]);
    expect(canon.errors).toHaveLength(1);
  });
});

describe("scope expression parser and matcher", () => {
  test("parses and matches cross-repo iOS TypeScript bug cut using natural repo.* syntax", () => {
    const expr = "repo.* & platform.ios & lang.typescript & kind.bug";
    const parsed = parseScope(expr);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.referencedAxes).toEqual(["kind", "lang", "platform", "repo"]);
    }

    const matching = deriveFacets({
      repoSlug: "acme/mobile",
      kind: "issue",
      labels: ["bug"],
      paths: ["apps/ios/src/Login.tsx"],
    });
    const swiftOnly = deriveFacets({
      repoSlug: "acme/mobile",
      kind: "issue",
      labels: ["bug"],
      paths: ["apps/ios/Sources/Login.swift"],
    });

    // repo.* matches both single-segment and org.repo slugs naturally
    expect(matchScope(expr, matching)).toBe(true);
    expect(matchScope(expr, swiftOnly)).toBe(false);
    // Specific org wildcard still matches org.repo cleanly
    expect(matchScope("repo.acme.*", matching)).toBe(true);
    expect(matchScope("repo.other.*", matching)).toBe(false);
    // Path axes still preserve shallow * vs recursive ** depth semantics
    expect(matchScope("path.apps.ios.src.*", matching)).toBe(true);
    expect(matchScope("path.apps.*", matching)).toBe(false);
    expect(matchScope("path.apps.**", matching)).toBe(true);
  });

  test("supports boolean OR, NOT, grouping, and sub-team cuts", () => {
    const expr = "(team.mobile | team.infra) & state.blocked & !kind.chore";
    const parsed = parseScope(expr);
    expect(parsed.ok).toBe(true);

    expect(matchScope(expr, ["team.mobile", "state.blocked", "kind.bug"])).toBe(true);
    expect(matchScope(expr, ["team.infra", "state.blocked", "kind.chore"])).toBe(false);
    expect(matchScope(expr, ["team.sales", "state.blocked", "kind.bug"])).toBe(false);
    expect(matchScope("*", [])).toBe(true);
  });

  test("rejects invalid enum values and unregistered axes with helpful suggestions", () => {
    const badLang = parseScope("repo.** & lang.ts");
    expect(badLang.ok).toBe(false);
    if (!badLang.ok) {
      expect(badLang.errors[0]?.suggestion).toBe("lang.typescript");
    }

    const badSyntax = parseScope("platform.ios lang.typescript");
    expect(badSyntax.ok).toBe(false);
    if (!badSyntax.ok) {
      expect(badSyntax.errors[0]?.message).toContain('Did you forget "&" or "|"');
    }

    expect(() => matchScope("unknown.axis", ["platform.ios"], DEFAULT_SCOPE_TAXONOMY)).toThrow(/Unknown scope axis/);
  });
});
