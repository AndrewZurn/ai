import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('./find-cleanup-candidates.mjs', import.meta.url));

test('dev output modes select build artifacts and tool-specific output trees', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cleanup-scan-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const excluded = [
    'dev/app/src/fixture.rlib',
    'dev/app/build/notes.md',
    'dev/app/node_modules/pkg/dist/dependency.min.js',
    'dev/app/.git/build/objects.pack',
    'dev/app/build/tmp-notes/input.txt',
    'dev/app/rebuild/tmp/input.txt',
    'dev/app/node_modules/pkg/build/tmp/skipped.bin',
    'dev/app/.gradle/local.properties',
  ];
  const generated = [
    'dev/app/build/tmp/compiler/state.bin',
    'dev/app/target/streams/log',
    'dev/app/build/XCBuildData/build.db',
    'dev/app/.gradle/9.2.1/executionHistory/executionHistory.bin',
    'dev/app/.next/cache/webpack/blob',
  ];
  const files = [
    ...excluded,
    ...generated,
    'dev/app/target/release/lib.rlib',
    'Documents/notes.md',
    'development/notes.md',
  ];
  for (const file of files) {
    const path = join(home, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
  }
  function scan(...args) {
    return execFileSync(process.execPath, [scanner, '--days', '0', '--min-mib', '0', ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: home },
    });
  }
  const report = scan();
  assert.match(report, /lib\.rlib/);
  assert.match(report, /Documents\/notes\.md/);
  const script = scan('--delete-script', join(home, 'dev/app'));
  assert.match(script, /^confirm_delete .*lib\.rlib'$/m);
  for (const file of generated) {
    assert.ok(report.includes(file), file);
    assert.ok(script.includes(file), file);
  }
  for (const file of excluded) {
    assert.ok(!report.includes(file), file);
    assert.ok(!script.includes(file), file);
  }
  assert.match(scan(join(home, 'development')), /development\/notes\.md/);
  assert.match(scan(join(home, 'dev/app/node_modules/pkg/dist')), /No matching files/);
});

test('dev defaults to 10 MiB while other roots retain 100 MiB', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cleanup-size-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const files = [
    ['dev/app/build/tmp/exact.bin', 10],
    ['dev/app/build/tmp/small.bin', 9],
    ['Documents/medium.bin', 99],
    ['Documents/large.bin', 100],
  ];
  for (const [name, size] of files) {
    const path = join(home, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
    await truncate(path, size * 1024 ** 2);
  }
  function scan(...args) {
    return execFileSync(process.execPath, [scanner, '--days', '0', ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: home },
    });
  }
  const report = scan();
  assert.match(report, /exact\.bin/);
  assert.match(report, /large\.bin/);
  assert.doesNotMatch(report, /small\.bin|medium\.bin/);
  assert.doesNotMatch(scan('--min-mib', '100', '--delete-script'), /exact\.bin/);
  assert.match(scan('--min-mib', '0'), /small\.bin/);
});

test('--all-files selects by size throughout the supplied directory', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cleanup-all-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'dev/app');
  const nested = join(root, 'node_modules/pkg/.hidden');
  await mkdir(nested, { recursive: true });
  for (const [path, bytes] of [
    [join(nested, 'recent'), 2 * 1024 ** 2],
    [join(root, 'exact'), 1024 ** 2],
    [join(root, 'small'), 1024 ** 2 - 1],
    [join(home, 'outside'), 1024 ** 2],
  ]) {
    await writeFile(path, '');
    await truncate(path, bytes);
  }
  await symlink(home, join(nested, 'link'));
  function scan(...args) {
    return execFileSync(process.execPath, [scanner, '--all-files', '--min-mib', '1', root, ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: home },
    });
  }
  const paths = scan(nested).trimEnd().split('\n').slice(1)
    .map(line => JSON.parse(line.split('\t')[2]));
  assert.deepEqual(paths, [join(nested, 'recent'), join(root, 'exact')]);
  assert.match(scan('--days', '90'), /No matching files/);
  assert.match(scan('--delete-script'), /confirm_delete .*\/\.hidden\/recent'$/m);
});
