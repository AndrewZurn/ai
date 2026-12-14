import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isReportArtifact } from "./artifact-paths.js";
import { candidateIgnoreMatcher } from "./candidate-ignore.js";
import { lstatIfPresent, matchesIdentity } from "./file-stat.js";
import { sha256 } from "./protocol.js";

const exec = promisify(execFile);

async function git(directory, args, signal) {
  return (await exec("git", args, {
    cwd: directory, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, signal,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })).stdout;
}

export async function repository(directory) {
  return (await git(directory, ["rev-parse", "--show-toplevel"])).toString().trim();
}

export async function trackedFiles(directory) {
  return new Set((await git(directory, ["ls-files", "--cached", "-z"]))
    .toString().split("\0").filter(Boolean));
}

// Hash contents, not only the diff: staged, unstaged, and non-ignored
// untracked files all matter. Never follow a symlink outside the checkout.
export async function snapshot(directory, artifacts = [], {
  reviewedPaths = [], approved = false, candidateIgnore = [], signal,
} = {}) {
  const ignored = candidateIgnoreMatcher(candidateIgnore);
  const hash = createHash("sha256");
  const add = value => {
    const bytes = Buffer.from(value);
    hash.update(`${bytes.length}:`);
    hash.update(bytes);
  };
  const index = await git(directory, ["ls-files", "--stage", "-z"], signal);
  const indexFingerprint = sha256(index);
  add(index);
  const indexEntries = index.toString().split("\0").filter(Boolean);
  const entryPath = entry => entry.slice(entry.indexOf("\t") + 1);
  const tracked = new Set(indexEntries.map(entryPath));
  const submodules = new Set(indexEntries.filter(entry => entry.startsWith("160000 ")).map(entryPath));
  const provenance = new Map(artifacts.filter(entry => isReportArtifact(entry.file))
    .map(entry => [entry.file, entry]));
  const retained = new Set(reviewedPaths);
  // Keep approved paths visible after commits or index/ignore changes.
  const files = [...new Set([
    ...(await git(directory, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], signal))
      .toString().split("\0").filter(Boolean),
    ...retained,
  ])].sort();
  const reviewed = [];
  // HEAD is optional for a repository with no commits.
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"], signal)
    .catch(error => {
      if (error.code === 1) return Buffer.from("unborn");
      throw error;
    });
  add(head);
  const headFingerprint = sha256(head);
  const manifest = [];
  for (const file of files) {
    signal?.throwIfAborted();
    if (path.isAbsolute(file) || file.split("/").includes("..")) {
      throw new Error(`Unsafe repository path: ${file}`);
    }
    // Exempt only untracked output, never index entries or reviewed paths.
    if (!tracked.has(file) && !retained.has(file) && ignored(file)) continue;
    // lstat on the final component alone would follow replaced parent links.
    const compareKnownPath = approved && (tracked.has(file) || retained.has(file));
    let parent = directory;
    let shadowed = false;
    for (const component of file.split("/").slice(0, -1)) {
      parent = path.join(parent, component);
      const stat = await lstatIfPresent(parent);
      if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) {
        if (!compareKnownPath) throw new Error(`Unsafe parent directory: ${file}`);
        shadowed = true;
        break;
      }
    }
    if (shadowed) continue;
    const full = path.join(directory, file);
    const stat = await lstatIfPresent(full);
    // In a checkout comparison, a directory replacing a file removes that
    // file from the manifest. Its listed descendants are checked separately.
    if (compareKnownPath && stat?.isDirectory() && !submodules.has(file)) continue;
    // After approval, staging an unchanged owned report is bookkeeping too.
    // Never exempt an artifact that was part of the reviewed candidate.
    const owned = (approved ? !retained.has(file) : !tracked.has(file)) &&
      provenance.get(file);
    let content;
    if (owned && stat?.isFile() && (stat.mode & 0o777) === 0o600 &&
      ["temporary", "report"].includes(owned.kind) && matchesIdentity(owned.identity, stat)) {
      content = await fs.readFile(full, { signal });
      if (sha256(content) === owned.sha256) continue;
    }
    reviewed.push(file);
    add(file);
    if (!stat) {
      add("deleted");
      manifest.push({ path: file, kind: "deleted", mode: null, digest: sha256("deleted") });
    } else if (stat.isSymbolicLink()) {
      add("symlink");
      const target = await fs.readlink(full);
      add(target);
      manifest.push({ path: file, kind: "symlink", mode: null, digest: sha256(target) });
    } else if (stat.isFile()) {
      const mode = stat.mode & 0o777;
      const bytes = content ?? await fs.readFile(full, { signal });
      add(`file:${mode}`);
      add(bytes);
      manifest.push({ path: file, kind: "file", mode, digest: sha256(bytes) });
    } else {
      throw new Error(`Cannot fingerprint directory/submodule or special file: ${file}`);
    }
  }
  return {
    digest: hash.digest("hex"), files: reviewed,
    manifest: { head: headFingerprint, index: indexFingerprint, files: manifest },
  };
}
