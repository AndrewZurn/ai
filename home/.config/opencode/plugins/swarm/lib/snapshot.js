import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isReportArtifact } from "./artifact-paths.js";
import { candidateIgnoreMatcher } from "./candidate-ignore.js";

const exec = promisify(execFile);

async function git(directory, args) {
  return (await exec("git", args, {
    cwd: directory, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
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
  reviewedPaths = [], approved = false, candidateIgnore = [],
} = {}) {
  const ignored = candidateIgnoreMatcher(candidateIgnore);
  const hash = createHash("sha256");
  const fingerprint = value => createHash("sha256").update(value).digest("hex");
  const add = value => {
    const bytes = Buffer.from(value);
    hash.update(`${bytes.length}:`);
    hash.update(bytes);
  };
  const index = await git(directory, ["ls-files", "--stage", "-z"]);
  const indexFingerprint = fingerprint(index);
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
    ...(await git(directory, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]))
      .toString().split("\0").filter(Boolean),
    ...retained,
  ])].sort();
  const reviewed = [];
  // HEAD is optional for a repository with no commits.
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"])
    .catch(error => {
      if (error.code === 1) return Buffer.from("unborn");
      throw error;
    });
  add(head);
  const headFingerprint = fingerprint(head);
  const manifest = [];
  for (const file of files) {
    if (path.isAbsolute(file) || file.split("/").includes("..")) {
      throw new Error(`Unsafe repository path: ${file}`);
    }
    // Exempt only untracked output, never index entries or reviewed paths.
    if (!tracked.has(file) && !retained.has(file) && ignored(file)) continue;
    // lstat on the final component alone would follow replaced parent links.
    const indexOnly = approved && tracked.has(file) && !retained.has(file);
    let parent = directory;
    let shadowed = false;
    for (const component of file.split("/").slice(0, -1)) {
      parent = path.join(parent, component);
      const stat = await fs.lstat(parent).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) {
        if (!indexOnly) throw new Error(`Unsafe parent directory: ${file}`);
        shadowed = true;
        break;
      }
    }
    if (shadowed) continue;
    const full = path.join(directory, file);
    const stat = await fs.lstat(full).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    // A mixed reset can leave old cached file paths over current directories.
    // The retained paths and Git's untracked listing still check their contents.
    if (indexOnly && stat?.isDirectory() && !submodules.has(file)) continue;
    // After approval, staging an unchanged owned report is bookkeeping too.
    // Never exempt an artifact that was part of the reviewed candidate.
    const owned = (approved ? !retained.has(file) : !tracked.has(file)) &&
      provenance.get(file);
    let content;
    if (owned && stat?.isFile() && (stat.mode & 0o777) === 0o600) {
      const identityMatches = owned.identity && owned.identity.dev === stat.dev &&
        owned.identity.ino === stat.ino && owned.identity.birthtime === stat.birthtimeMs;
      if (["temporary", "report"].includes(owned.kind) && identityMatches) {
        content = await fs.readFile(full);
        if (createHash("sha256").update(content).digest("hex") === owned.sha256) continue;
      }
    }
    reviewed.push(file);
    add(file);
    if (!stat) {
      add("deleted");
      manifest.push({ path: file, kind: "deleted", mode: null, digest: fingerprint("deleted") });
    } else if (stat.isSymbolicLink()) {
      add("symlink");
      const target = await fs.readlink(full);
      add(target);
      manifest.push({ path: file, kind: "symlink", mode: null, digest: fingerprint(target) });
    } else if (stat.isFile()) {
      const mode = stat.mode & 0o777;
      const bytes = content ?? await fs.readFile(full);
      add(`file:${mode}`);
      add(bytes);
      manifest.push({ path: file, kind: "file", mode, digest: fingerprint(bytes) });
    } else {
      throw new Error(`Cannot fingerprint directory/submodule or special file: ${file}`);
    }
  }
  return {
    digest: hash.digest("hex"), files: reviewed,
    manifest: { head: headFingerprint, index: indexFingerprint, files: manifest },
  };
}
