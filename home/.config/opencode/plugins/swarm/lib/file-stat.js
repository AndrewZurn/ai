import fs from "node:fs/promises";

export const lstatIfPresent = file => fs.lstat(file).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

export const matchesIdentity = (recorded, stat) => recorded?.dev === stat.dev &&
  recorded?.ino === stat.ino && recorded?.birthtime === stat.birthtimeMs;
