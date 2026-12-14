# 01 — Prove the microVM runtime

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract. This plan defines the scope of this run.

**Entry:** First implementation run. **Decision:** Can one local runtime support autonomous test engineering on Apple Silicon macOS and Arch/Omarchy with KVM? Prototype the hard cases before changing any OpenCode agent or permissions.

## Deliverable and sequence

1. Provide a repeatable probe under `scripts/agent-sandbox/spike/`, with small synthetic fixtures or a documented public fixture pinned to a revision. Make host preflight read-only: identify OS, architecture, runtime version, virtualization access, available resources, and missing setup. Separate operator-approved provisioning and downloads from preflight. Diagnose absent prerequisites without installing anything automatically.
2. Try [Microsandbox](https://github.com/superradcompany/microsandbox) first. Record exact runtime, image digest per architecture, kernel/toolchain versions and launch settings. Prepare a disposable Linux guest with Bash, Git, Node, Python, a JDK, Gradle wrapper support, Docker/Compose, Chromium and Playwright MCP. Begin measurements at 4 vCPUs, 8 GiB RAM, 32 GiB disk; these are trial values.
3. Transfer a test workspace including an uncommitted change. Run the app, browser, Docker daemon, and test services **inside** the VM. Use no host mounts, Docker socket, credentials, agent forwarding or published ports. Set a host-enforced deny-by-default policy allowing only public dependency endpoints. Document required registry auth, distribution and CDN redirects by hostname. A missing endpoint must produce an error without interactive escalation.
4. If a material requirement fails, record the failure and apply the same tests to [Matchlock](https://github.com/jingkaihe/matchlock). Require the same boundary on Linux/Firecracker and macOS/Virtualization.framework. Do not substitute unrestricted networking or a shared Docker daemon to obtain a passing result.

For each dependency flow record the read operation, registry or artifact path, redirects and any anonymous pull-token scope. Deny publishing and unrelated resources on shared hosts. Where the runtime cannot enforce that distinction, preload a verified artifact or use a controlled read-only mirror of the public source; never allow an entire general-purpose CDN for one Gradle distribution.

## Acceptance tests

Run the following matrix on **each** target host. Record commands, exit status, observable results, host architecture, and whether dependencies were cached. Use synthetic markers and controlled destinations for isolation checks.

| Check | Passing evidence |
|---|---|
| Node, Python, shell | Real tests and a compound shell probe run; a deliberately failing assertion returns a nonzero exit. Guest writes leave host files untouched. |
| Gradle and private Docker | An actual Gradle/Testcontainers test starts a service, interacts with it, and verifies a result. A separate Compose check starts and tears down its stack. The host daemon is not used. |
| Playwright MCP | The MCP server controls guest Chromium against a guest-local app, performs an interaction, checks a changed page state and captures retrievable evidence. |
| Network | From clean caches, Gradle, a package manager and Docker fetch their dependencies. Demonstrate denial of an unrelated path on an otherwise approved shared endpoint, a publish operation against a controlled fixture, and an unapproved redirect. Shell, a nested container and the browser cannot reach a host marker service, private destinations or an unrelated public endpoint. |
| Files and identity | A host-only marker, host credentials and host sockets are unavailable. Guest deletion or replacement of the source copy leaves the original intact. |
| Lifecycle and limits | Show a background service working across commands, then exercise timeout, cancellation during startup and execution, and repeated cleanup. Verify configured limits, no surviving owned VM/process, and a clean second run. |

Measure cold image preparation, warm VM startup, representative workspace transfer, per-command overhead, cold/warm Gradle, Docker and browser startup, peak memory, and teardown. Record workload size and sample count; compare the same workloads on each runtime evaluated.

## Decision and handoff

Produce a short decision with the per-host matrix, reproduction instructions, timings, effective public registry list, and any outstanding failures. Store small results in the report; do not commit large images, caches, credentials or raw machine dumps. Choose one runtime for Plan 02 only when the isolation, lifecycle, and required workload checks pass on both target platforms. A no-go or unavailable second host is a valid spike result, but does not authorize production rollout.
