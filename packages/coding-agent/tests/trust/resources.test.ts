import { describe, expect, it } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createCodingAgentProjectTrust,
  repositoryExtensionsResource,
  repositorySettingsResource,
} from "../../src/trust/resources.ts";
import { trustKeyOf } from "../../src/trust/store.ts";
import { withTemporaryDirectory } from "../support/process.ts";

async function layout(directory: string) {
  const home = join(directory, "home");
  const repoRoot = join(directory, "repo");
  const folder = join(repoRoot, ".coding-agent");
  await mkdir(join(folder, "extensions", "packaged"), { recursive: true });
  await mkdir(home);
  return { home, repoRoot, folder };
}

describe("the Gated Resources that Coding Agent registers", () => {
  it("finds the repository Extension candidates, and nothing in an empty folder", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { repoRoot, folder } = await layout(directory);
      const resource = repositoryExtensionsResource();
      expect(resource).toMatchObject({ id: "extensions", label: "Repository Extensions" });
      expect(await resource.detect(repoRoot)).toEqual([]);

      await writeFile(join(folder, "extensions", "single.ts"), "export default () => {};");
      await writeFile(join(folder, "extensions", "notes.md"), "not an extension");
      await writeFile(join(folder, "extensions", "packaged", "index.ts"), "export default 1;");
      expect(await resource.detect(repoRoot)).toEqual([
        join(folder, "extensions", "packaged", "index.ts"),
        join(folder, "extensions", "single.ts"),
      ]);
    });
  });

  it("finds the Repository Settings File only when it is there", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot, folder } = await layout(directory);
      const resource = repositorySettingsResource({ home });
      expect(resource).toMatchObject({ id: "settings", label: "Repository Settings File" });
      expect(await resource.detect(repoRoot)).toEqual([]);

      await writeFile(join(folder, "settings.json"), "{}");
      expect(await resource.detect(repoRoot)).toEqual([join(folder, "settings.json")]);
    });
  });

  it("does not count the Global Settings File as a Repository Settings File", async () => {
    await withTemporaryDirectory(async (directory) => {
      // CODING_AGENT_HOME is the `.coding-agent` folder of the repository itself.
      const repoRoot = join(directory, "repo");
      const home = join(repoRoot, ".coding-agent");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.json"), "{}");
      expect(await repositorySettingsResource({ home }).detect(repoRoot)).toEqual([]);
    });
  });
});

describe("the Project Trust of an interactive process", () => {
  it("asks for a repository with Gated Resources, and saves the decision in CODING_AGENT_HOME", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot, folder } = await layout(directory);
      await writeFile(join(folder, "settings.json"), "{}");
      const projectTrust = createCodingAgentProjectTrust({
        home,
        repoRoot,
        defaultProjectTrust: () => "ask",
      });
      expect(await projectTrust.refresh()).toMatchObject({
        decision: "undecided",
        ask: true,
        resources: [
          {
            id: "settings",
            label: "Repository Settings File",
            paths: [join(folder, "settings.json")],
          },
        ],
      });

      expect(await projectTrust.decide("trust")).toMatchObject({ ok: true });
      expect(projectTrust.isTrusted("settings")).toBe(true);
      const saved = JSON.parse(await readFile(join(home, "trust.json"), "utf8"));
      expect(Object.keys(saved.roots)).toEqual([trustKeyOf(repoRoot)]);
    });
  });

  it("leaves a damaged trust.json byte for byte unchanged", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot, folder } = await layout(directory);
      await writeFile(join(folder, "settings.json"), "{}");
      const damaged = Buffer.from('{ "version": 1, "roots": { "secret-root": \u00ff', "latin1");
      await writeFile(join(home, "trust.json"), damaged);
      const projectTrust = createCodingAgentProjectTrust({
        home,
        repoRoot,
        defaultProjectTrust: () => "ask",
      });
      await projectTrust.refresh();
      const notices = projectTrust.drainNotices();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(join(home, "trust.json"));
      expect(notices[0]).not.toContain("secret-root");
      expect(await projectTrust.decide("trust")).toMatchObject({ ok: false, code: "write_failed" });
      expect(await projectTrust.decide("distrust")).toMatchObject({
        ok: false,
        code: "write_failed",
      });
      expect(await readFile(join(home, "trust.json"))).toEqual(damaged);
    });
  });
});
