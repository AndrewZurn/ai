import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const verifier = fileURLToPath(new URL("./image/verify-oci.py", import.meta.url));

test("verify the native manifest and reject wrong platforms and corrupt layers", (t) => {
  const work = mkdtempSync(join(tmpdir(), "spike-oci-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const layout = join(work, "layout");
  const blobs = join(layout, "blobs/sha256");
  mkdirSync(blobs, { recursive: true });
  function blob(bytes) {
    const hex = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(blobs, hex), bytes);
    return { digest: `sha256:${hex}`, size: Buffer.byteLength(bytes) };
  }
  const config = blob(JSON.stringify({ os: "linux", architecture: "arm64" }));
  const layer = blob("fixture");
  const manifest = blob(JSON.stringify({ config, layers: [layer] }));
  manifest.mediaType = "application/vnd.oci.image.manifest.v1+json";
  writeFileSync(join(layout, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
  writeFileSync(join(layout, "index.json"), JSON.stringify({ manifests: [manifest] }));
  const archive = join(work, "image.tar");
  function pack() {
    const tar = spawnSync("tar", ["-cf", archive, "-C", layout, "index.json", "oci-layout", "blobs"]);
    assert.equal(tar.status, 0, tar.stderr.toString());
  }
  function verify(arch) {
    return spawnSync("python3", [verifier, archive, arch], { encoding: "utf8" });
  }
  pack();
  const valid = verify("arm64");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), manifest.digest);
  assert.notEqual(verify("amd64").status, 0);
  writeFileSync(join(blobs, layer.digest.slice(7)), "corrupt");
  pack();
  const corrupt = verify("arm64");
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /Digest mismatch/);
});
