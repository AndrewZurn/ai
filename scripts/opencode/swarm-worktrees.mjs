import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkoutIdentity } from "../../home/.config/opencode/plugins/swarm/lib/file-stat.js";
import { sha256 } from "../../home/.config/opencode/plugins/swarm/lib/protocol.js";
import { branchState, checkoutGit, worktreeList } from "../../home/.config/opencode/plugins/swarm/lib/web-checkout.js";

const changed = "The worktree or branch changed. Refresh the project list.";
const treeKey = (project, directory) => sha256(JSON.stringify([project.id, directory]));

// Resolve only Git's own worktree registrations. Browser values never select
// filesystem paths, including when the project has duplicate OpenCode records.
export async function resolveTree(project, tree) {
  const main = project.canonical;
  if (!await checkoutIdentity(main)) throw new Error("Git checkout unavailable.");
  const registrations = await worktreeList(main);
  const trees = registrations.filter(t => path.isAbsolute(t.directory) && !/[\x00-\x1f\x7f]/.test(t.directory))
    .map(t => ({ ...t, key: treeKey(project, t.directory) }));
  if (trees[0]?.directory !== main) throw new Error(changed);
  const selected = tree == null ? trees[0] : trees.find(t => t.key === tree);
  if (!selected) throw new Error(changed);
  const { directory, key } = selected;
  const identity = await checkoutIdentity(directory);
  if (!identity) throw new Error(changed);
  const state = await branchState(directory, registrations);
  const common = await checkoutGit(main, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common !== `${state.common}\n`) throw new Error(changed);
  const source = sha256(JSON.stringify([key, identity, state.revision]));
  return { directory, tree: key, trees, source, state };
}

export async function createTree(project, selected, branch,
  base = path.join(os.homedir(), ".local", "share", "oc2-swarms", "worktrees")) {
  if (typeof branch !== "string" || !branch || branch.length > 200 || branch.startsWith("-") ||
      branch.includes("\0") || branch === "HEAD" ||
      !await checkoutGit(selected.directory, "check-ref-format", `refs/heads/${branch}`).then(() => true, () => false))
    throw new Error("Enter a valid new Git branch name.");
  const { head } = selected.state;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error("Commit the source branch first.");
  const folder = `${branch.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48)}-${randomUUID()}`;
  const directory = path.join(base, folder);
  if (selected.trees.some(t => directory.startsWith(t.directory + path.sep)))
    throw new Error("Cannot create a worktree inside an existing checkout.");
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (await realpath(base) !== base) throw new Error("Worktree storage must be a canonical directory.");
  // Git rejects existing branches. Pin the displayed commit even if HEAD moves.
  try {
    await checkoutGit(selected.directory, "worktree", "add", "--no-track", "-b", branch, "--", directory, head);
  } catch {
    throw new Error("Git could not create the worktree. Check for an existing branch and refresh before retrying.");
  }
  const tree = treeKey(project, directory);
  const result = await resolveTree(project, tree);
  if (result.state.branch !== branch || result.state.head !== head)
    throw new Error(`Worktree created at ${directory}, but its branch or commit changed. Refresh before launching.`);
  return { tree };
}
