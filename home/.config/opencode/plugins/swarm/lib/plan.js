import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { requireThat, sha256 } from "./protocol.js";
import { PlanReadError } from "./plan-diagnostics.js";

export function planCommand(text) {
  // The dashboard serializes the filename as one JSON string. A filename can
  // contain both kinds of quote and must never become task instructions.
  const web = text.match(/^--web ([0-9a-f]{64}):([0-9a-f]{64}):([0-9a-f]{64}) --plan ("(?:[^"\\]|\\.)*")(?:\s+([\s\S]*))?$/);
  if (web) return { web: { checkout: web[1], revision: web[2], branch: web[3] }, plan: JSON.parse(web[4]),
    task: web[5]?.trim() || "Implement the referenced plan." };
  const match = text.trim().match(/^--plan(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:\s+([\s\S]*))?$/);
  requireThat(match, 'Usage: /swarm --plan <path> [task and acceptance criteria]. Quote paths with spaces.');
  return { plan: match[1] ?? match[2] ?? match[3], task: match[4]?.trim() || "Implement the referenced plan." };
}

// Discovery only reads metadata. Compare it with the opened descriptor after
// authorization, which can block while the user reviews a permission request.
export function planRevision(file, stat) {
  return sha256(JSON.stringify([file, stat.dev, stat.ino, stat.size, Math.trunc(stat.mtimeMs), Math.trunc(stat.ctimeMs)]));
}

export async function readPlan(directory, reference, authorize, revision) {
  const source = path.resolve(directory, reference);
  const changed = "The selected plan changed. Refresh the plan list and select it again.";
  let stage = "resolve";
  let handle;
  try {
    const file = await fs.realpath(source);
    if (revision) requireThat(file === source && file.startsWith(path.join(directory, "plans") + path.sep) &&
      /\.(md|markdown)$/i.test(file), changed);
    stage = "authorize";
    await authorize(file);
    stage = "open";
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    stage = "stat";
    const stat = await handle.stat();
    stage = "validate";
    requireThat(stat.isFile() && stat.size <= 1024 * 1024, "Plan must be a text file no larger than 1 MiB.");
    if (revision) requireThat(planRevision(file, stat) === revision && await fs.realpath(source) === source, changed);
    stage = "read";
    const bytes = await handle.readFile();
    stage = "validate";
    requireThat(bytes.length <= 1024 * 1024, "Plan must be no larger than 1 MiB.");
    if (revision) requireThat(planRevision(file, await handle.stat()) === revision, changed);
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Plan must contain valid UTF-8 text.");
    }
    requireThat(content.trim() && !content.includes("\0"),
      "Plan must contain nonempty text no larger than 1 MiB.");
    const result = { reference: source, path: file, content, sha256: sha256(bytes) };
    stage = "close";
    await handle.close();
    handle = undefined;
    return result;
  } catch (error) {
    // SDK permission rejections have control-flow semantics; retain identity.
    if (stage === "authorize") throw error;
    // Preserve the original typed SDK/OS error without flattening its cause.
    const failure = new PlanReadError(stage, error);
    // Keep existing direct readPlan callers' useful messages and OS codes.
    failure.message = error?.message ?? failure.message;
    if (typeof error?.code === "string") failure.code = error.code;
    throw failure;
  } finally {
    // A close failure must not replace the original authorization/read failure.
    if (handle) await handle.close().catch(() => {});
  }
}
