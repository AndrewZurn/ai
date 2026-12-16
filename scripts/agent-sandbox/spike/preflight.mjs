import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { totalmem } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const GiB = 1024 ** 3;
export const target = { cpus: 4, memoryBytes: 8 * GiB, diskBytes: 32 * GiB };
const runtimes = { microsandbox: "msb", matchlock: "matchlock" };

function query(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 16 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status,
    output: result.status === 0 ? result.stdout.trim() : "",
    error: result.error?.code ?? result.signal ?? null,
  };
}

function kvmAccess() {
  try {
    if (!statSync("/dev/kvm").isCharacterDevice()) return "not a character device";
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
    return "read/write permissions present";
  } catch (error) {
    return error.code;
  }
}

export function preflight(runtime, {
  run = query, kvm = kvmAccess, platform = process.platform, arch = process.arch,
  memoryBytes = totalmem(), diskPath = process.cwd(),
} = {}) {
  if (!Object.hasOwn(runtimes, runtime)) throw new Error("Unknown runtime");
  const failures = [];
  const warnings = ["Preflight does not boot a VM or prove virtualization access or policy."];
  const virtualization = { bootVerified: false };
  const kernel = run("uname", ["-sr"]);
  let cpus;
  let osVersion;
  if (platform === "darwin") {
    osVersion = run("sw_vers", ["-productVersion"]).output;
    cpus = Number(run("sysctl", ["-n", "hw.logicalcpu"]).output);
    virtualization.hvSupport = run("sysctl", ["-n", "kern.hv_support"]).output;
    if (arch !== "arm64" || virtualization.hvSupport !== "1") {
      failures.push("Apple Silicon and kern.hv_support=1 are required. Use a native arm64 Node.");
    }
  } else if (platform === "linux") {
    cpus = Number(run("getconf", ["_NPROCESSORS_ONLN"]).output);
    virtualization.kvm = kvm();
    if (virtualization.kvm !== "read/write permissions present") {
      failures.push("Enable KVM and have the operator grant this account read/write access to /dev/kvm.");
    }
    if (!["arm64", "x64"].includes(arch)) failures.push("Use an arm64 or x64 Linux host.");
  } else {
    failures.push("Use Apple Silicon macOS or KVM Linux.");
  }
  const df = run("df", ["-Pk", diskPath]);
  const available = df.output.split("\n").at(-1).trim().split(/\s+/)[3];
  const diskBytesFree = /^\d+$/.test(available ?? "") ? Number(available) * 1024 : null;
  if (!cpus || cpus < target.cpus) failures.push("Fewer than four online CPUs detected.");
  if (memoryBytes <= target.memoryBytes) failures.push("More than 8 GiB of host RAM is required.");
  if (diskBytesFree === null || diskBytesFree < target.diskBytes) {
    failures.push("Could not confirm 32 GiB free. Run preflight on the runtime storage filesystem.");
  }
  const version = run(runtimes[runtime], ["--version"]);
  if (version.status !== 0 || !version.output) {
    failures.push(`No usable ${runtimes[runtime]} --version. Ask the operator to install or repair ${runtime}.`);
  }
  warnings.push("Check peak available RAM and runtime cache/storage headroom separately before launch.");
  return {
    runtime, version, platform, arch, kernel, osVersion, virtualization,
    resources: { onlineCpus: cpus || null, memoryBytes, diskBytesFree, diskPath },
    target, failures, warnings, status: failures.length ? "blocked" : "preflight-only",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [runtime = "microsandbox", ...extra] = process.argv.slice(2);
  if (extra.length || !Object.hasOwn(runtimes, runtime)) {
    console.error("Usage: node preflight.mjs [microsandbox|matchlock]");
    process.exitCode = 2;
  } else {
    const result = preflight(runtime);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.failures.length ? 1 : 0;
  }
}
