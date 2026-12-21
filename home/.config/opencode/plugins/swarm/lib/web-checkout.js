import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isReportArtifact } from "./artifact-paths.js";
import { sha256 } from "./protocol.js";

const execute = promisify(execFile);

export async function checkoutGit(directory, ...args) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE ||
      process.env.GIT_COMMON_DIR || process.env.GIT_OBJECT_DIRECTORY || process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES)
    throw new Error("Launch requires a standard Git checkout and index.");
  const { stdout } = await execute("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: directory, maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

export async function worktreeList(directory) {
  const records = await checkoutGit(directory, "worktree", "list", "--porcelain", "-z");
  const trees = [];
  for (const entry of records.split("\0\0")) {
    const [first, ...fields] = entry.split("\0");
    if (!first.startsWith("worktree ") || fields.some(f => f.startsWith("prunable") || f === "bare")) continue;
    const prefix = "branch refs/heads/";
    const branch = fields.find(f => f.startsWith(prefix))?.slice(prefix.length);
    trees.push({ directory: first.slice("worktree ".length), branch });
  }
  return trees;
}

// Pin the Git repository, branch and commit separately from the directory and
// plan identities. A checkout can switch branches during a permission prompt.
export async function branchState(directory, registrations) {
  const [paths, status, index, trees] = await Promise.all([
    checkoutGit(directory, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"),
    checkoutGit(directory, "status", "--porcelain=v2", "--branch", "--no-renames",
      "--untracked-files=all", "--ignore-submodules=none", "-z"),
    checkoutGit(directory, "ls-files", "-v", "-z"),
    registrations ?? worktreeList(directory),
  ]);
  const [root, common] = paths.split("\n");
  if (root !== directory || !common) throw new Error("Git checkout root changed. Refresh the project list.");
  const entries = status.split("\0");
  const header = name => entries.find(line => line.startsWith(name))?.slice(name.length);
  const head = header("# branch.oid ");
  const branch = header("# branch.head ");
  if (!branch || !head) throw new Error("Cannot determine the current Git branch.");
  if (!trees.some(t => t.directory === directory && (t.branch ?? "(detached)") === branch))
    throw new Error("The worktree or branch changed. Refresh the project list.");
  const shared = trees.some(t => t.directory !== directory && t.branch === branch);
  // These index flags can hide working-copy edits even from porcelain status.
  const hidden = index.split("\0").some(entry => /^[a-zS] /.test(entry));
  // Match the dashboard commit preview: generated untracked reports stay out.
  const dirty = entries.some(line => line && !line.startsWith("# ") &&
    !(line.startsWith("? ") && isReportArtifact(line.slice(2))));
  return { branch, head, common, dirty, hidden, shared, revision: sha256(JSON.stringify([common, branch, head])) };
}

export function requireCleanBranch(state, revision) {
  if (state.revision !== revision || state.branch === "(detached)" || state.head === "(initial)")
    throw new Error("The branch or commit changed. Refresh and select a local branch with a commit.");
  if (state.shared) throw new Error("This branch is checked out more than once. Choose New worktree.");
  if (state.hidden) throw new Error("Git index has assume-unchanged or skip-worktree files. Check the index or choose New worktree.");
  if (state.dirty) throw new Error("Uncommitted changes. Commit them or choose New worktree.");
}
