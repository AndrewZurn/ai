import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));

test("basic tests require the transferred uncommitted content and check a deliberate failure", t => {
  const dir = mkdtempSync(join(tmpdir(), "microvm-fixture-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fixture, dir, { recursive: true });
  const run = () => spawnSync("bash", [join(dir, "basic.sh")], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const baseline = run();
  assert.equal(baseline.status, 1, baseline.stderr);
  assert.match(baseline.stderr, /'baseline'/);
  writeFileSync(join(dir, "message.txt"), "uncommitted-spike\n");
  const edited = run();
  assert.equal(edited.status, 0, edited.stderr);
  assert.match(edited.stdout, /compound shell passed\ndeliberate assertion exit=1/);
  assert.match(edited.stderr, /Ran 1 test/);
});

test("workload entrypoints refuse execution without explicit guest acknowledgment", () => {
  const env = { ...process.env, SPIKE_DISPOSABLE_GUEST: "" };
  for (const [command, file] of [["bash", "containers.sh"], [process.execPath, "browser.mjs"]]) {
    const result = spawnSync(command, [join(fixture, file)], { env, encoding: "utf8", timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Run only inside the disposable Linux guest/);
  }
});
