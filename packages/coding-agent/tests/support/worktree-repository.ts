import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { worktreeFolderName } from "../../src/worktree.ts";
import { initRepository } from "./git.ts";
import { withTemporaryDirectory } from "./process.ts";

// A repository in `shop`, and the folder that `--worktree fix-login` gives its Worktree under a
// CODING_AGENT_HOME beside it.
export const withWorktreeRepository = (
  body: (shop: string, worktree: string, env: { CODING_AGENT_HOME: string }) => Promise<void>,
) =>
  withTemporaryDirectory(async (root) => {
    const shop = join(root, "shop");
    const home = join(root, "agent-home");
    await mkdir(shop);
    await initRepository(shop);
    const folder = worktreeFolderName(await realpath(join(shop, ".git")));
    const worktree = join(home, "worktrees", folder, "fix-login");
    await body(shop, worktree, { CODING_AGENT_HOME: home });
  });
