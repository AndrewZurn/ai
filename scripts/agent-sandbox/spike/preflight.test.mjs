import assert from "node:assert/strict";
import { test } from "node:test";
import { preflight, target } from "./preflight.mjs";

function fake(overrides = {}) {
  return (command, args) => {
    const key = [command, ...args].join(" ");
    const data = {
      "uname -sr": "test kernel",
      "df -Pk /probe": "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 90000000 1000000 89000000 2% /probe",
      "sysctl -n kern.hv_support": "1",
      "sysctl -n hw.logicalcpu": "12",
      "sw_vers -productVersion": "27.0",
      "getconf _NPROCESSORS_ONLN": "8",
      "msb --version": "msb 1.2.3",
      "matchlock --version": "matchlock 1.2.3",
      ...overrides,
    };
    assert.ok(Object.hasOwn(data, key), `unexpected host command: ${key}`);
    return data[key] === null
      ? { status: null, output: "", error: "ENOENT" }
      : { status: 0, output: data[key], error: null };
  };
}

const mac = { platform: "darwin", arch: "arm64", diskPath: "/probe", memoryBytes: 2 * target.memoryBytes };

test("Mac preflight reports sizing and a version; it does not report a VM pass", () => {
  const result = preflight("microsandbox", { ...mac, run: fake() });
  assert.equal(result.status, "preflight-only");
  assert.equal(result.version.output, "msb 1.2.3");
  assert.equal(result.virtualization.bootVerified, false);
  assert.deepEqual(result.target, target);
});

test("missing Mac runtime, virtualization and space all block the probe", () => {
  const result = preflight("microsandbox", {
    ...mac, run: fake({ "msb --version": null, "sysctl -n kern.hv_support": "0", "df -Pk /probe": null }),
  });
  assert.equal(result.status, "blocked");
  assert.match(result.failures.join("\n"), /Apple Silicon.*\n.*32 GiB.*\n.*install or repair microsandbox/);
});

test("Linux fallback reports missing KVM permissions even with Matchlock installed", () => {
  const result = preflight("matchlock", {
    ...mac, platform: "linux", arch: "x64", run: fake(), kvm: () => "EACCES",
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.version.output, "matchlock 1.2.3");
  assert.equal(result.virtualization.kvm, "EACCES");
});
