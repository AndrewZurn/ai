import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { candidateIgnoreMatcher } from "./candidate-ignore.js";
import { isReportArtifact } from "./artifact-paths.js";
import { checkoutIdentity, lstatIfPresent } from "./file-stat.js";
import { requireThat, sha256 } from "./protocol.js";

const execute = promisify(execFile);
const stale = "The checkout changed. Close and reopen Commit to review the current files.";

async function git(directory, args, { index, signal, read = true, objects } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":" };
  if (index) env.GIT_INDEX_FILE = index;
  if (objects) {
    env.GIT_OBJECT_DIRECTORY = objects.temp;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects.original);
  }
  const { stdout } = await execute("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: directory, env, signal, encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  });
  if (read) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
}

async function inspect(gate, run, input, signal) {
  const directory = gate.directory;
  requireThat(await checkoutIdentity(directory) === input.checkout, stale);
  const read = (...args) => git(directory, args, { signal });
  requireThat(await read("rev-parse", "--show-toplevel") === `${directory}\n`, stale);
  const branch = (await read("symbolic-ref", "--quiet", "HEAD").catch(() => "")).trim();
  requireThat(branch.startsWith("refs/heads/"), "Switch to a local branch before committing.");
  const gitDir = (await read("rev-parse", "--absolute-git-dir")).replace(/\n$/, "");
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"])
    requireThat(!await lstatIfPresent(path.join(gitDir, marker)), "Finish the current Git operation before committing.");
  const head = (await read("rev-parse", "--verify", "--quiet", "HEAD").catch(error => {
    if (error.code === 1) return "";
    throw error;
  })).trim();
  const index = await read("ls-files", "--stage", "-v", "-z");
  // These flags suppress worktree differences even when the index contains
  // a different blob. Reject them on both preview and confirmation.
  requireThat(!index.split("\0").some(entry => /^[a-zS] /.test(entry)),
    "Commit does not support assume-unchanged or skip-worktree entries. Check the Git index.");
  const status = await read("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z");
  const ignored = candidateIgnoreMatcher(run.candidateIgnore);
  const report = path.relative(directory, path.resolve(directory, run.htmlReport.path));
  const files = [], stagedReports = [];
  for (const entry of status.split("\0").filter(Boolean)) {
    const code = entry.slice(0, 2), file = entry.slice(3);
    requireThat(!code.includes("U") && code !== "AA" && code !== "DD",
      "Resolve Git conflicts before committing.");
    if (file === report || isReportArtifact(file)) {
      if (code[0] !== " " && code !== "??") stagedReports.push(file);
      continue;
    }
    if (code === "??" && ignored(file)) continue;
    files.push({ code, path: file });
  }
  const revision = sha256(JSON.stringify([input.checkout, run.id, run.candidate.id, gitDir, branch, head, index, status]));
  return { branch: branch.slice("refs/heads/".length), head, revision, files, gitDir, stagedReports };
}

// Git consumes literal, NUL-delimited paths, including filenames starting with
// a dash or containing whitespace. Never stage paths supplied by the browser.
async function stagePaths(directory, options, paths, operation) {
  if (!paths.length) return;
  const spec = path.join(path.dirname(options.index), "paths");
  await fs.writeFile(spec, paths.join("\0") + "\0");
  // Private index maintenance must not trigger the checkout's index hooks.
  await git(directory, ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", ...operation,
    `--pathspec-from-file=${spec}`, "--pathspec-file-nul"], options);
}

async function copyIndex(original, index) {
  const stat = await lstatIfPresent(original);
  if (!stat) return;
  requireThat(stat.isFile(), "Commit requires a regular Git index.");
  await fs.copyFile(original, index);
}

// Build the same tree for preview and confirmation. A staged edit reverted
// in the working copy has no net change, even though status shows "MM".
async function prepare(directory, state, temp, signal, write) {
  const options = { index: path.join(temp, "index"), signal };
  if (!write) {
    // A preview must not leave even unreachable blobs in the repository.
    const original = await git(directory, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { signal });
    options.objects = { original: original.replace(/\n$/, ""), temp: path.join(temp, "objects") };
    await fs.mkdir(options.objects.temp);
  }
  await copyIndex(path.join(state.gitDir, "index"), options.index);
  const working = state.files.filter(f => f.code[1] !== " ").map(f => f.path);
  await stagePaths(directory, options, working, ["add", "--all"]);
  await stagePaths(directory, options, state.stagedReports, ["reset", "--quiet"]);
  const tree = (await git(directory, ["-c", "core.hooksPath=/dev/null", "write-tree"], options)).trim();
  const diff = await git(directory, ["diff", "--cached", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--name-status", "-z"], options);
  const allowed = new Set(state.files.map(file => file.path));
  const entries = diff.split("\0"), files = [];
  for (let i = 0; i < entries.length - 1; i += 2) {
    requireThat(allowed.has(entries[i + 1]), stale);
    files.push({ code: entries[i], path: entries[i + 1] });
  }
  return { files, tree, index: options.index, revision: sha256(`${state.revision}:${tree}`) };
}

async function createCommit(directory, state, preview, message, signal) {
  const options = { index: preview.index, signal };
  const hook = (name, ...args) => git(directory, ["hook", "run", "--ignore-missing", name, "--", ...args],
    { ...options, read: false });
  const file = path.join(path.dirname(preview.index), "COMMIT_EDITMSG");
  try {
    await hook("pre-commit");
    await fs.writeFile(file, `${message.trim()}\n`, { mode: 0o600 });
    await hook("prepare-commit-msg", file, "message");
    await hook("commit-msg", file);
    requireThat((await fs.readFile(file, "utf8")).trim(), "A Git hook cleared the commit message.");
    // git commit would reread the mutable index after running hooks. Pin the
    // exact approved tree, and refuse hooks that changed what was staged.
    requireThat((await git(directory, ["-c", "core.hooksPath=/dev/null", "write-tree"], options)).trim() === preview.tree,
      "A Git hook changed the staged files. Review the changes before committing.");
    const sign = await git(directory, ["config", "--type=bool", "--default=false", "--get", "commit.gpgSign"], options);
    const parent = state.head ? ["-p", state.head] : [];
    return (await git(directory, ["commit-tree", preview.tree, ...parent,
      ...(sign.trim() === "true" ? ["-S"] : []), "-F", file], options)).trim();
  } catch (error) {
    const reason = error.stderr?.toString().trim().split("\n")[0] || (error.code ? null : error.message);
    throw new Error(`Git commit failed. ${reason?.slice(0, 300) || "Check Git identity, signing and hooks."}`);
  }
}

async function commit(gate, run, input, state, temp, signal) {
  const { directory } = gate;
  const original = path.join(state.gitDir, "index");
  const lock = `${original}.lock`;
  const handle = await fs.open(lock, "wx", 0o600).catch(() => {
    throw new Error("Git cannot lock the index. Check for another Git operation.");
  });
  let hash;
  try {
    await handle.close();
    requireThat((await inspect(gate, run, input, signal)).revision === state.revision, stale);
    const preview = await prepare(directory, state, temp, signal, true);
    requireThat(preview.revision === input.revision && preview.files.length, stale);
    // Update only confirmed paths. Leave staged reports and entries with no
    // net change exactly as the operator staged them.
    const publish = path.join(temp, "publish");
    await copyIndex(original, publish);
    await stagePaths(directory, { index: publish, signal }, preview.files.map(f => f.path),
      ["reset", "--quiet", preview.tree]);
    hash = await createCommit(directory, state, preview, input.message, signal);
    const verified = await gate.verifyApproved(run, signal);
    requireThat(verified.status === "matches", "The checkout no longer matches the approved candidate.");
    requireThat((await inspect(gate, run, input, signal)).revision === state.revision, stale);
    gate.runtime.guard();
    // Compare and swap the displayed branch. Once started, finish publishing
    // the index even if the browser disconnects.
    await git(directory, ["update-ref", "-m", `commit: ${input.message.trim().split("\n")[0]}`,
      `refs/heads/${state.branch}`, hash, state.head], { index: preview.index, read: false });
    try {
      await fs.rename(publish, original);
    } catch {
      throw new Error("Git created the commit. Check HEAD and the index in the checkout before continuing.");
    }
  } finally {
    await fs.unlink(lock);
  }
  // Git treats post-commit as advisory; it cannot veto an existing commit.
  await git(directory, ["hook", "run", "--ignore-missing", "post-commit"], { read: false }).catch(() => {});
  return { hash, branch: state.branch };
}

// Both operations hold the controller's enrollment lock. A newer swarm cannot
// replace the approved run while this operator action is in progress.
export async function approvedCommit(gate, input, signal, write) {
  const run = gate.run;
  requireThat(run?.id === input.runID && run.root === input.root && run.candidate?.id === input.candidate &&
    run.directory === gate.directory && run.location === gate.directory &&
    run.phase === "APPROVED" && run.htmlReport?.path && run.htmlReport.candidate === input.candidate &&
    !run.operatorStop && !run.stopsPending && !run.stopFailures?.length,
  "Commit requires the current approved run, a completed report and no pending stop.");
  requireThat(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE &&
    !process.env.GIT_OBJECT_DIRECTORY && !process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    "Commit requires a standard Git checkout and index.");
  if (write) requireThat(typeof input.message === "string" && input.message.trim() && !input.message.includes("\0") &&
    input.message.length <= 4096, "Enter a commit message of up to 4,096 characters.");
  const state = await inspect(gate, run, input, signal);
  const verification = await gate.verifyApproved(run, signal);
  requireThat(verification.status === "matches",
    "Cannot confirm that the checkout matches the approved candidate. Check the changes before committing.");
  const temp = await fs.mkdtemp(path.join(state.gitDir, "swarm-commit-"));
  try {
    if (write) return await commit(gate, run, input, state, temp, signal);
    const preview = await prepare(gate.directory, state, temp, signal, false);
    return { revision: preview.revision, files: preview.files, branch: state.branch };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
