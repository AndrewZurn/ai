import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { requireThat } from "./protocol.js";
import { PlanReadError } from "./plan-diagnostics.js";

export function planCommand(text) {
  const match = text.trim().match(/^--plan(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:\s+([\s\S]*))?$/);
  requireThat(match, 'Usage: /swarm --plan <path> [task and acceptance criteria]. Quote paths with spaces.');
  return { plan: match[1] ?? match[2] ?? match[3], task: match[4]?.trim() || "Implement the referenced plan." };
}

export async function readPlan(directory, reference, authorize) {
  const source = path.resolve(directory, reference);
  let stage = "resolve";
  let handle;
  try {
    const file = await fs.realpath(source);
    stage = "authorize";
    await authorize(file);
    stage = "open";
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    stage = "stat";
    const stat = await handle.stat();
    stage = "validate";
    requireThat(stat.isFile() && stat.size <= 1024 * 1024, "Plan must be a text file no larger than 1 MiB.");
    stage = "read";
    const bytes = await handle.readFile();
    stage = "validate";
    requireThat(bytes.length <= 1024 * 1024, "Plan must be no larger than 1 MiB.");
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Plan must contain valid UTF-8 text.");
    }
    requireThat(content.trim() && !content.includes("\0"),
      "Plan must contain nonempty text no larger than 1 MiB.");
    const result = { reference: source, path: file, content, sha256: createHash("sha256").update(bytes).digest("hex") };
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
