import { describe, expect, test } from "bun:test";
import { applyPackageDeltaFilter, applyPackageFilter } from "../src/packages/filter.ts";
import type { PackageOfferedResources, PackageResourceEntry } from "../src/packages/manifest.ts";

function entry(relativePath: string): PackageResourceEntry {
  return {
    path: `/pkg/${relativePath}`,
    canonicalPath: `/pkg/${relativePath}`,
    relativePath,
  };
}

const OFFERED: PackageOfferedResources = {
  extensions: [entry("extensions/a.ts"), entry("extensions/b.ts"), entry("extensions/c.ts")],
  skills: [entry("skills/flat.md"), entry("skills/alpha/SKILL.md"), entry("skills/beta/SKILL.md")],
  prompts: [entry("prompts/review.md"), entry("prompts/nested/deploy.md")],
};

describe("applyPackageFilter — Stage 2 4-pass filter", () => {
  test("applies plain/glob -> ! -> + -> - strictly within offered set and [] disables all", () => {
    const result = applyPackageFilter(OFFERED, {
      extensions: [
        "extensions/*.ts",
        "!extensions/b.ts",
        "!extensions/c.ts",
        "+extensions/b.ts",
        "+extensions/unoffered.ts",
        "-extensions/a.ts",
      ],
      skills: ["!skills/alpha", "+skills/alpha", "-skills/beta"],
      prompts: [],
    });

    expect(result.resources.extensions.map((e) => e.relativePath)).toEqual(["extensions/b.ts"]);
    expect(result.resources.skills.map((s) => s.relativePath)).toEqual([
      "skills/flat.md",
      "skills/alpha/SKILL.md",
    ]);
    expect(result.resources.prompts).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  test("ignores unknown filter keys fail-open with a warning diagnostic", () => {
    const result = applyPackageFilter(OFFERED, {
      extensions: ["-extensions/c.ts"],
      themes: ["dark"],
    } as Record<string, unknown>);

    expect(result.resources.extensions.map((e) => e.relativePath)).toEqual([
      "extensions/a.ts",
      "extensions/b.ts",
    ]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("unknown_filter_key");
    expect(result.diagnostics[0]?.key).toBe("themes");
  });
});

describe("applyPackageDeltaFilter — autoload: false sequential delta", () => {
  test("evaluates patterns sequentially (last match wins) while keeping unmatched baseline state", () => {
    const baseline: PackageOfferedResources = {
      extensions: [entry("extensions/a.ts"), entry("extensions/b.ts")],
      skills: [entry("skills/alpha/SKILL.md")],
      prompts: [entry("prompts/review.md")],
    };

    const result = applyPackageDeltaFilter(OFFERED, baseline, {
      // Disable all via !*, then re-enable c.ts, then disable c.ts, then re-enable b.ts -> only b.ts
      extensions: ["!extensions/*", "+extensions/c.ts", "-extensions/c.ts", "+extensions/b.ts"],
      // Unmatched skills/alpha/SKILL.md stays enabled; enable beta via parent dir
      skills: ["+skills/beta"],
      // Omitted prompts keeps baseline
    });

    expect(result.resources.extensions.map((e) => e.relativePath)).toEqual(["extensions/b.ts"]);
    expect(result.resources.skills.map((s) => s.relativePath)).toEqual([
      "skills/alpha/SKILL.md",
      "skills/beta/SKILL.md",
    ]);
    expect(result.resources.prompts.map((p) => p.relativePath)).toEqual(["prompts/review.md"]);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("applyPackageDeltaFilter — empty array clears resource type", () => {
  test("disables all resources of a type when delta explicitly specifies []", () => {
    const baseline: PackageOfferedResources = {
      extensions: [entry("extensions/a.ts")],
      skills: [entry("skills/alpha/SKILL.md")],
      prompts: [entry("prompts/review.md")],
    };
    const result = applyPackageDeltaFilter(OFFERED, baseline, {
      skills: [],
    });
    expect(result.resources.extensions.map((e) => e.relativePath)).toEqual(["extensions/a.ts"]);
    expect(result.resources.skills).toEqual([]);
    expect(result.resources.prompts.map((p) => p.relativePath)).toEqual(["prompts/review.md"]);
  });
});
