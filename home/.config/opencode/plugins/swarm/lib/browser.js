import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);

export function browserCommand(file, platform = process.platform) {
  const url = pathToFileURL(file).href;
  // Target a web browser on macOS, not an editor registered for .html documents.
  const commands = {
    darwin: ["/usr/bin/open", ["-b", "com.apple.Safari", url]],
    linux: ["xdg-open", [url]],
    win32: ["rundll32", ["url.dll,FileProtocolHandler", url]],
  };
  if (!commands[platform]) throw new Error(`Automatic browser opening is unsupported on ${platform}.`);
  return commands[platform];
}

export async function openReport(file, signal) {
  const [command, args] = browserCommand(file);
  await exec(command, args, { timeout: 15_000, signal });
}
