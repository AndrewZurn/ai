import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SwarmController } from "../lib/controller.js";
import { checkoutIdentity } from "../lib/file-stat.js";
import { operatorDefinition, registerOperator } from "../lib/operator.js";
import { sha256 } from "../lib/protocol.js";
import { snapshot } from "../lib/snapshot.js";

async function fixture(t, unborn = false) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-commit-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: "pipe" });
  const write = (file, text) => fs.writeFile(path.join(directory, file), text);
  git("init", "-q", "-b", "feature");
  git("config", "user.name", "Swarm test");
  git("config", "user.email", "swarm@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", ".git/hooks");
  if (!unborn) {
    await write("tracked", "original");
    await write("removed", "remove");
    await write(".gitignore", "ignored\n");
    git("add", ".");
    git("commit", "-qm", "Baseline");
    await write("tracked", "staged");
    git("add", "tracked");
    await write("tracked", "final");
    await fs.unlink(path.join(directory, "removed"));
    await write("ignored", "ignored");
    await write("generated.log", "excluded");
  }
  await write("new file", "new");
  await write(":(glob)*", "literal");
  const candidateIgnore = ["*.log"];
  const candidate = { id: "candidate", ...await snapshot(directory, [], { candidateIgnore }) };
  const file = `.swarms/run_${"a".repeat(32)}-html_${"b".repeat(32)}.html`;
  await fs.mkdir(path.join(directory, ".swarms"));
  await write(file, "Report");
  const report = path.join(directory, file);
  await fs.chmod(report, 0o600);
  const stat = await fs.stat(report);
  const artifacts = [{ file, kind: "report", sha256: sha256("Report"),
    identity: { dev: stat.dev, ino: stat.ino, birthtime: stat.birthtimeMs } }];
  const run = { id: "run", root: "ses_root", directory, location: directory, phase: "APPROVED",
    candidate, candidateIgnore, htmlReport: { path: report, candidate: candidate.id }, jobs: [] };
  let handlers;
  const ctx = {
    storage: { get: async key => key.endsWith("/artifacts") ? artifacts : run },
    rpc: { register: async (_, methods) => { handlers = methods; } },
  };
  const gate = new SwarmController(ctx, directory);
  t.after(() => gate.close());
  await registerOperator(ctx, gate, operatorDefinition);
  const target = { root: run.root, runID: run.id, candidate: candidate.id, checkout: await checkoutIdentity(directory) };
  const context = { error: (_, message) => { throw new Error(message); } };
  return { run, git, directory, file, write, gate,
    preview: extra => handlers.commitPreview({ ...target, ...extra }, context),
    commit: (revision, extra) => handlers.commit({ ...target, revision, message: "Approved work", ...extra }, context) };
}

test("approved commit includes staged, unstaged, new and deleted files, excluding reports and ignored output", async t => {
  const f = await fixture(t);
  const before = f.git("ls-files", "--stage");
  const objects = f.git("count-objects");
  const preview = await f.preview();
  assert.equal(preview.branch, "feature");
  assert.deepEqual(preview.files.map(p => p.path).sort(), [":(glob)*", "new file", "removed", "tracked"]);
  assert.equal(f.git("ls-files", "--stage"), before);
  assert.equal(f.git("count-objects"), objects);
  const message = "-m $(ignored)\n\nLocal change";
  const result = await f.commit(preview.revision, { message });
  assert.equal(result.hash, f.git("rev-parse", "HEAD").trim());
  assert.equal(f.git("log", "-1", "--format=%B").trim(), message);
  assert.equal(f.git("show", "HEAD:tracked"), "final");
  assert.deepEqual(f.git("ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"),
    [".gitignore", ":(glob)*", "new file", "tracked"]);
  assert.equal(f.git("diff", "--cached", "--name-only"), "");
  assert.deepEqual((await f.preview()).files, []);
  await assert.rejects(f.commit(preview.revision), /checkout changed/);
  assert.equal(f.git("rev-list", "--count", "HEAD").trim(), "2");
});

test("an already staged HTML report remains staged and outside the commit", async t => {
  const f = await fixture(t);
  f.git("add", f.file);
  const preview = await f.preview();
  await f.commit(preview.revision);
  assert.equal(f.git("diff", "--cached", "--name-only").trim(), f.file);
  assert(!f.git("ls-tree", "-r", "--name-only", "HEAD").includes(".swarms/"));
});

test("committing a linked worktree keeps the main branch, index and working files intact", async t => {
  const f = await fixture(t);
  const before = () => [f.git("rev-parse", "HEAD"), f.git("ls-files", "--stage"),
    f.git("status", "--porcelain"), f.git("diff", "--no-ext-diff", "--no-textconv")];
  const initial = before();
  const directory = `${f.directory}-parallel`;
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  f.git("worktree", "add", "-qb", "parallel", directory, "HEAD");
  await fs.writeFile(path.join(directory, "tracked"), "parallel work");
  const candidate = { id: "other", ...await snapshot(directory) };
  const run = { id: "linked", root: "linked-root", directory, location: directory, phase: "APPROVED",
    candidate, htmlReport: { path: path.join(directory, f.file), candidate: candidate.id }, jobs: [] };
  let handlers;
  const ctx = {
    storage: { get: async key => key.endsWith("/artifacts") ? [] : run },
    rpc: { register: async (_, methods) => { handlers = methods; } },
  };
  const gate = new SwarmController(ctx, directory);
  t.after(() => gate.close());
  await registerOperator(ctx, gate, operatorDefinition);
  const target = { root: run.root, runID: run.id, candidate: candidate.id, checkout: await checkoutIdentity(directory) };
  const context = { error: (_, message) => { throw new Error(message); } };
  const preview = await handlers.commitPreview(target, context);
  assert.equal(preview.branch, "parallel");
  await handlers.commit({ ...target, revision: preview.revision, message: "Parallel edit" }, context);
  assert.equal(f.git("show", "parallel:tracked"), "parallel work");
  assert.deepEqual(before(), initial);
});

test("an initial commit can start with no real Git index", async t => {
  const f = await fixture(t, true);
  const preview = await f.preview();
  await f.commit(preview.revision);
  assert.equal(f.git("show", "HEAD:new file"), "new");
  assert.equal(f.git("diff", "--cached", "--name-only"), "");
});

test("a failed hook preserves the existing staging, worktree, HEAD and unrelated locks", async t => {
  const f = await fixture(t);
  const preview = await f.preview();
  const index = f.git("ls-files", "--stage");
  const head = f.git("rev-parse", "HEAD");
  const lock = path.join(f.directory, ".git/index.lock");
  await f.write(".git/index.lock", "other process");
  await assert.rejects(f.commit(preview.revision), /lock the index/);
  assert.equal(await fs.readFile(lock, "utf8"), "other process");
  await fs.unlink(lock);
  await f.write(".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
  await fs.chmod(path.join(f.directory, ".git/hooks/pre-commit"), 0o700);
  await assert.rejects(f.commit(preview.revision), /Git commit failed/);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("ls-files", "--stage"), index);
  assert.equal(await fs.readFile(path.join(f.directory, "tracked"), "utf8"), "final");
  assert(!(await fs.readdir(path.join(f.directory, ".git"))).some(p => p === "index.lock" || p.startsWith("swarm-commit-")));
});

test("a successful hook cannot add excluded files or replace a confirmed blob", async t => {
  const f = await fixture(t);
  const head = f.git("rev-parse", "HEAD");
  const before = f.git("ls-files", "--stage");
  const hook = ".git/hooks/pre-commit";
  await f.write(hook, "#!/bin/sh\ngit add -A\n");
  await fs.chmod(path.join(f.directory, hook), 0o700);
  const { revision } = await f.preview();
  await assert.rejects(f.commit(revision), /hook changed the staged files/);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("ls-files", "--stage"), before);
  await f.write(hook, `#!/bin/sh\ngit update-index --cacheinfo 100644,${f.git("rev-parse", ":tracked").trim()},tracked\n`);
  await assert.rejects(f.commit(revision), /hook changed the staged files/);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("ls-files", "--stage"), before);
});

test("message hooks run before publication and post-commit sees the new HEAD", async t => {
  const f = await fixture(t);
  for (const [name, script] of [
    ["prepare-commit-msg", 'printf "\\nSource: %s\\n" "$2" >> "$1"'],
    ["commit-msg", 'printf "Checked\\n" >> "$1"'],
    ["post-commit", "git rev-parse HEAD > .git/observed"],
  ]) {
    const hook = `.git/hooks/${name}`;
    await f.write(hook, `#!/bin/sh\n${script}\n`);
    await fs.chmod(path.join(f.directory, hook), 0o700);
  }
  const { hash } = await f.commit((await f.preview()).revision);
  assert.equal(f.git("log", "-1", "--format=%B").trim(), "Approved work\n\nSource: message\nChecked");
  assert.equal((await fs.readFile(path.join(f.directory, ".git/observed"), "utf8")).trim(), hash);
});

test("a hook that edits an approved working file without staging it prevents publication", async t => {
  const f = await fixture(t);
  const head = f.git("rev-parse", "HEAD");
  const index = f.git("ls-files", "--stage");
  const hook = ".git/hooks/commit-msg";
  await f.write(hook, "#!/bin/sh\nprintf 'changed' > tracked\n");
  await fs.chmod(path.join(f.directory, hook), 0o700);
  await assert.rejects(f.commit((await f.preview()).revision), /approved candidate/);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("ls-files", "--stage"), index);
});

test("a required signature cannot silently fall back to an unsigned commit", async t => {
  const f = await fixture(t);
  const head = f.git("rev-parse", "HEAD");
  f.git("config", "commit.gpgSign", "true");
  f.git("config", "gpg.format", "openpgp");
  f.git("config", "gpg.openpgp.program", path.join(f.directory, ".git/missing-signer"));
  await assert.rejects(f.commit((await f.preview()).revision), /Git commit failed/);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("show", ":tracked"), "staged");
});

test("assume-unchanged and skip-worktree cannot hide unapproved staged content", async t => {
  const f = await fixture(t);
  const { revision } = await f.preview();
  const head = f.git("rev-parse", "HEAD");
  // The fixture has different staged and approved worktree contents for tracked.
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    f.git("update-index", `--${flag}`, "tracked");
    await assert.rejects(f.preview(), /assume-unchanged or skip-worktree/);
    await assert.rejects(f.commit(revision), /assume-unchanged or skip-worktree/);
    assert.equal(f.git("rev-parse", "HEAD"), head);
    assert.equal(f.git("show", ":tracked"), "staged");
    f.git("update-index", `--no-${flag}`, "tracked");
  }
});

test("a staged edit reverted in the worktree stays out of the preview and the commit", async t => {
  const f = await fixture(t);
  await f.write(".gitignore", "staged only\n");
  f.git("add", ".gitignore");
  await f.write(".gitignore", "ignored\n");
  assert.match(f.git("status", "--porcelain", "--", ".gitignore"), /^MM /);
  const preview = await f.preview();
  assert(!preview.files.some(file => file.path === ".gitignore"));
  await f.commit(preview.revision);
  assert.equal(f.git("show", "HEAD:.gitignore"), "ignored\n");
  assert.equal(f.git("show", "HEAD:tracked"), "final");
  assert.equal(f.git("show", ":.gitignore"), "staged only\n");
  assert.deepEqual((await f.preview()).files, []);
});

test("both actions require the current approved run, matching report, checkout, candidate and clear stop state", async t => {
  const f = await fixture(t);
  const { revision } = await f.preview();
  for (const changes of [{ phase: "BUILDING" }, { phase: "BLOCKED" }, { phase: "CANCELLED" },
    { operatorStop: {} }, { stopFailures: [{}] }, { htmlReport: null }, { htmlReport: { path: "old", candidate: "old" } }]) {
    const saved = { ...f.run };
    Object.assign(f.run, changes);
    await assert.rejects(f.preview(), /current approved/);
    await assert.rejects(f.commit(revision), /current approved/);
    for (const key in changes) f.run[key] = saved[key];
  }
  for (const input of [{ root: "other" }, { runID: "old" }, { candidate: "old" }, { checkout: "old" }])
    await assert.rejects(f.commit(revision, input), /current approved|checkout changed/);
  await assert.rejects(f.commit(revision, { message: "  " }), /commit message/);
  await f.write("tracked", "unreviewed");
  await assert.rejects(f.preview(), /approved candidate/);
  await assert.rejects(f.commit(revision), /approved candidate/);
  assert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1");
});

test("changing branch, staging, or Git operation after preview invalidates confirmation", async t => {
  const f = await fixture(t);
  const { revision } = await f.preview();
  f.git("switch", "-qc", "other");
  await assert.rejects(f.commit(revision), /checkout changed/);
  f.git("switch", "-q", "feature");
  f.git("add", "tracked");
  await assert.rejects(f.commit(revision), /checkout changed/);
  await f.write(".git/MERGE_HEAD", f.git("rev-parse", "HEAD"));
  await assert.rejects(f.preview(), /Git operation/);
  assert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1");
});
