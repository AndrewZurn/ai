import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { repository, snapshot } from "../lib/snapshot.js";

export async function gitFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-snapshot-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  await fs.writeFile(path.join(root, ".gitignore"), "ignored\n");
  await fs.writeFile(path.join(root, "code.js"), "original\n");
  git("add", ".");
  return { root, git, write: (file, text) => fs.writeFile(path.join(root, file), text) };
}

test("fingerprints staged, unstaged, untracked, deleted, and executable files", async t => {
  const f = await gitFixture(t);
  assert.equal(await repository(f.root), await fs.realpath(f.root));
  const first = await snapshot(f.root);
  assert.match(first.manifest.head, /^[a-f0-9]{64}$/);
  assert.match(first.manifest.index, /^[a-f0-9]{64}$/);
  await f.write("code.js", "unstaged\n");
  const unstaged = await snapshot(f.root);
  assert.notEqual(first.digest, unstaged.digest);
  assert.equal(first.manifest.index, unstaged.manifest.index);
  assert.notEqual(
    first.manifest.files.find(file => file.path === "code.js").digest,
    unstaged.manifest.files.find(file => file.path === "code.js").digest,
  );
  f.git("add", "code.js");
  const staged = await snapshot(f.root);
  assert.notEqual(unstaged.digest, staged.digest);
  assert.notEqual(unstaged.manifest.index, staged.manifest.index);
  await f.write("new.test.js", "untracked\n");
  const untracked = await snapshot(f.root);
  assert(untracked.files.includes("new.test.js"));
  assert(untracked.manifest.files.some(file =>
    file.path === "new.test.js" && file.kind === "file" && file.mode === 0o644));
  await f.write("ignored", "generated output\n");
  assert.equal(untracked.digest, (await snapshot(f.root)).digest);
  await fs.chmod(path.join(f.root, "new.test.js"), 0o755);
  const executable = await snapshot(f.root);
  assert.notEqual(untracked.digest, executable.digest);
  assert.equal(executable.manifest.files.find(file => file.path === "new.test.js").mode, 0o755);
  await fs.unlink(path.join(f.root, "code.js"));
  const deleted = await snapshot(f.root);
  assert.notEqual(first.digest, deleted.digest);
  assert.equal(deleted.manifest.files.find(file => file.path === "code.js").kind, "deleted");
});

test("symlinks are hashed as links and replaced parent links fail closed", async t => {
  const f = await gitFixture(t);
  await fs.symlink("/does/not/exist", path.join(f.root, "link"));
  assert((await snapshot(f.root)).files.includes("link"));
  await fs.mkdir(path.join(f.root, "nested"));
  await f.write("nested/file", "tracked");
  f.git("add", "nested/file");
  await fs.unlink(path.join(f.root, "nested/file"));
  await fs.rmdir(path.join(f.root, "nested"));
  await fs.symlink(os.tmpdir(), path.join(f.root, "nested"));
  await assert.rejects(snapshot(f.root), /Unsafe parent/);
});

test("post-approval index normalization still rejects submodules", async t => {
  const f = await gitFixture(t);
  const before = await snapshot(f.root);
  await fs.mkdir(path.join(f.root, "submodule"));
  f.git("update-index", "--add", "--cacheinfo", "160000", "a".repeat(40), "submodule");
  await assert.rejects(snapshot(f.root, [], {
    reviewedPaths: before.files, approved: true,
  }), /Cannot fingerprint directory\/submodule/);
});

test("configured untracked artifacts can be created, changed, chmodded and deleted", async t => {
  const f = await gitFixture(t);
  const options = { candidateIgnore: ["**/test-results/**"] };
  const before = await snapshot(f.root, [], options);
  await fs.mkdir(path.join(f.root, "test-results"));
  await f.write("test-results/output.txt", "first");
  assert.deepEqual(await snapshot(f.root, [], options), before);
  await f.write("test-results/output.txt", "changed");
  await fs.chmod(path.join(f.root, "test-results/output.txt"), 0o755);
  assert.deepEqual(await snapshot(f.root, [], options), before);
  assert.notEqual((await snapshot(f.root)).digest, before.digest, "default remains strict");
  await fs.unlink(path.join(f.root, "test-results/output.txt"));
  assert.deepEqual(await snapshot(f.root, [], options), before);
  await f.write("source.test.js", "new test");
  assert.notEqual((await snapshot(f.root, [], options)).digest, before.digest);
});

test("ignore patterns cannot exempt tracked files, index changes or retained approved paths", async t => {
  const f = await gitFixture(t);
  await fs.mkdir(path.join(f.root, "build"));
  await f.write("build/output.js", "tracked output");
  f.git("add", "build/output.js");
  const options = { candidateIgnore: ["**/build/**"] };
  const before = await snapshot(f.root, [], options);
  assert(before.files.includes("build/output.js"));
  await f.write("build/output.js", "unreviewed");
  assert.notEqual((await snapshot(f.root, [], options)).digest, before.digest);
  await f.write("build/output.js", "tracked output");
  f.git("rm", "--cached", "build/output.js");
  const after = await snapshot(f.root, [], { ...options, approved: true, reviewedPaths: before.files });
  assert(after.files.includes("build/output.js"), "reviewed paths survive removal from index");
  assert.notEqual(after.manifest.index, before.manifest.index, "index is never filtered");
  assert.deepEqual(after.manifest.files, before.manifest.files);
  await f.write("build/output.js", "hidden edit");
  const changed = await snapshot(f.root, [], { ...options, approved: true, reviewedPaths: before.files });
  assert.notDeepEqual(changed.manifest.files, before.manifest.files);
  f.git("add", "build/output.js");
  await fs.unlink(path.join(f.root, "build/output.js"));
  assert((await snapshot(f.root, [], options)).manifest.files.some(file =>
    file.path === "build/output.js" && file.kind === "deleted"));
});

test("tracked symlinks and submodules are not hidden by candidate exclusions", async t => {
  const f = await gitFixture(t);
  const options = { candidateIgnore: ["**/build/**"] };
  await fs.mkdir(path.join(f.root, "build"));
  await f.write("build/file", "tracked");
  f.git("add", "build/file");
  await fs.unlink(path.join(f.root, "build/file"));
  await fs.rmdir(path.join(f.root, "build"));
  await fs.symlink(os.tmpdir(), path.join(f.root, "build"));
  await assert.rejects(snapshot(f.root, [], options), /Unsafe parent/);
  await fs.unlink(path.join(f.root, "build"));
  f.git("rm", "--cached", "build/file");
  await fs.mkdir(path.join(f.root, "build"));
  await fs.mkdir(path.join(f.root, "build/module"));
  f.git("update-index", "--add", "--cacheinfo", "160000", "a".repeat(40), "build/module");
  await assert.rejects(snapshot(f.root, [], options), /Cannot fingerprint directory\/submodule/);
});
