import fs from "node:fs/promises";
import { sha256 } from "./protocol.js";

export async function checkoutIdentity(directory) {
  try {
    if (await fs.realpath(directory) !== directory) return null;
    const stat = await fs.lstat(directory, { bigint: true });
    return stat.isDirectory() ? sha256(`${directory}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`) : null;
  } catch { return null; }
}

export const lstatIfPresent = file => fs.lstat(file).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

export const matchesIdentity = (recorded, stat) => recorded?.dev === stat.dev &&
  recorded?.ino === stat.ino && recorded?.birthtime === stat.birthtimeMs;
