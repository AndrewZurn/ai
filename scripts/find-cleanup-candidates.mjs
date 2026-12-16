import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const mib = 1024 ** 2;
const dayMs = 86_400_000;
const devRoot = join(homedir(), 'dev');
const buildDirs = new Set(['build', 'dist', 'out', 'target', 'generated', '.build', '.next', 'CMakeFiles']);
const skippedDevDirs = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', 'Pods', '.venv', 'checkouts']);
const buildArtifact = /\.(?:o|obj|a|so|dylib|dll|pdb|class|jar|war|aar|apk|aab|rlib|rmeta|swiftmodule|wasm|tsbuildinfo|js\.map|css\.map|min\.js|min\.css|pack)$/i;
// These tool-specific subtrees contain generated output with arbitrary filenames.
const generatedSubtrees = [
  /(?:^|\/)build\/(?:tmp|intermediates|test-results|jacoco|XCBuildData|SwiftExplicitPrecompiledModules|[^/]+\.build)(?:\/|$)/,
  /(?:^|\/)target\/(?:streams|test-classes|generated-sources|(?:debug|release)\/(?:deps|incremental))(?:\/|$)/,
  /(?:^|\/)\.gradle\/\d+(?:\.\d+)+\/(?:executionHistory|fileHashes)(?:\/|$)/,
  /(?:^|\/)\.next\/(?:cache|static)(?:\/|$)/,
];
const usage = `Usage: node scripts/find-cleanup-candidates.mjs [--all-files] [--min-mib N] [--days N] [--delete-script] [--] [DIRECTORY ...]

List regular files at least N MiB in size (default: 10 under ~/dev, 100 elsewhere) that have not
been accessed or modified in at least N days (default: 90). Use --days 0
to ignore age. Results are sorted by file size. Nothing is deleted.
With --all-files DIRECTORY, search all subdirectories by size, including hidden
and dependency directories. Age is ignored unless --days is supplied.
Use --delete-script (formerly --delete-commands) to output a Bash script.
When run, it prompts for each file: Enter deletes, n skips, q quits.

Defaults: ~/Documents, ~/Downloads, ~/dev, ~/.Trash, ~/Library/Caches,
~/Library/Logs and ~/Library/Developer/Xcode/DerivedData. Supplying directories
replaces these defaults. Unless --all-files is used, under ~/dev only recognized artifacts and files in known
generated output subdirectories qualify. Symbolic link entries are skipped.`;

function threshold(value, name, unit) {
  const scaled = Number(value) * unit;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(scaled)) {
    throw new Error(`--${name} requires a non-negative whole number in range`);
  }
  return scaled;
}

function shellQuote(path) {
  // Bash and Zsh accept $'...' quoting. Escape non-printable bytes so
  // even filenames containing a newline produce a single command line.
  let quoted = "$'";
  for (const byte of Buffer.from(path)) {
    const char = String.fromCharCode(byte);
    if (char === "'" || char === '\\') quoted += `\\${char}`;
    else if (byte < 32 || byte > 126) quoted += `\\x${byte.toString(16).padStart(2, '0')}`;
    else quoted += char;
  }
  return `${quoted}'`;
}

function printDeleteScript(matches) {
  console.log('#!/usr/bin/env bash');
  if (!matches.length) {
    console.log("printf '%s\\n' 'No matching files found in the locations scanned.'");
    return;
  }
  console.log(String.raw`set -euo pipefail

# Read replies from the terminal so redirected input cannot confirm deletion.
exec 3<>/dev/tty

confirm_delete() {
  local path="$1" reply
  if [[ ! -f "$path" || -L "$path" ]]; then
    printf 'Skipping (no longer a regular file): %q\n' "$path" >&3
    return
  fi
  while true; do
    printf 'Permanently delete %q? [Enter=delete, n=skip, q=quit] ' "$path" >&3
    IFS= read -r reply <&3 || exit 0
    case "$reply" in
      '') /bin/rm -- "$path" </dev/null; return ;;
      n|N) return ;;
      q|Q) exit 0 ;;
    esac
  done
}
`);
  for (const file of matches) console.log(`confirm_delete ${shellQuote(file.path)}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      'all-files': { type: 'boolean' },
      'min-mib': { type: 'string' },
      days: { type: 'string' },
      'delete-script': { type: 'boolean' },
      'delete-commands': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }

  const allFiles = values['all-files'];
  if (allFiles && !positionals.length) throw new Error('--all-files requires a directory');
  const requestedMinBytes = values['min-mib'] === undefined
    ? undefined : threshold(values['min-mib'], 'min-mib', mib);
  const minIdleMs = threshold(values.days ?? (allFiles ? '0' : '90'), 'days', dayMs);
  const now = Date.now();
  const roots = positionals.length ? positionals : [
    'Documents', 'Downloads', 'dev', '.Trash', 'Library/Caches', 'Library/Logs',
    'Library/Developer/Xcode/DerivedData',
  ].map(path => join(homedir(), path));
  const pending = roots.map(path => resolve(path));
  const visited = new Set();
  const matches = [];

  function reportError(path, error) {
    console.error(`Skipped ${JSON.stringify(path)}: ${error.code ?? error.message}`);
    process.exitCode = 1;
  }

  while (pending.length) {
    const directory = pending.pop();
    if (visited.has(directory)) continue;
    visited.add(directory);
    const inDev = directory === devRoot || directory.startsWith(`${devRoot}/`);
    const restrictDev = inDev && !allFiles;
    const devPath = restrictDev ? directory.slice(devRoot.length + 1) : '';
    const devParts = devPath.split('/');
    if (devParts.some(part => skippedDevDirs.has(part))) continue;
    const inBuildDir = devParts.some(part => buildDirs.has(part) || part.startsWith('cmake-build-'));
    const inGeneratedDir = restrictDev && generatedSubtrees.some(pattern => pattern.test(devPath));
    const minBytes = requestedMinBytes ?? (inDev ? 10 : 100) * mib;
    try {
      const info = await lstat(directory);
      if (info.isSymbolicLink()) continue;
      for await (const entry of await opendir(directory)) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          pending.push(path);
        } else if (entry.isFile()) {
          if (restrictDev && !inGeneratedDir && !(inBuildDir && buildArtifact.test(entry.name))) continue;
          try {
            const file = await lstat(path);
            const idleMs = now - Math.max(file.atimeMs, file.mtimeMs);
            if (file.isFile() && file.size >= minBytes && (minIdleMs === 0 || idleMs >= minIdleMs)) {
              matches.push({ path, size: file.size, days: Math.floor(idleMs / dayMs) });
            }
          } catch (error) {
            if (error.code !== 'ENOENT') reportError(path, error);
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' || positionals.length) reportError(directory, error);
    }
  }

  matches.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  if (values['delete-script'] || values['delete-commands']) {
    printDeleteScript(matches);
    return;
  }
  if (!matches.length) {
    console.log('No matching files found in the locations scanned.');
    return;
  }
  console.log('Size (MiB)\tDays idle\tPath');
  for (const file of matches) {
    console.log(`${(file.size / mib).toFixed(1)}\t${file.days}\t${JSON.stringify(file.path)}`);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
