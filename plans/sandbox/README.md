# Local sandboxes for OpenCode subagents

**Outcome:** Dispatch `test-engineer`, leave it running, and receive an independent review of the exact candidate. After machine setup, its shell commands, dependency installs, integration tests, and browser checks require **zero per-command approvals**. A tool or dependency the sandbox cannot provide produces a concrete limitation in the report.

**Status:** Proposed. The first decision is whether a local microVM can run the required workloads on both Apple Silicon macOS and Arch Linux/Omarchy with KVM. No runtime has passed that gate yet.

## Authority and execution order

This README is authoritative for initiative scope, dependencies, and the isolation contract. Each numbered file is a self-contained plan for one `/swarm` run. The controller pins **one file** at enrollment; it does not load this README or linked plans as additional requirements. Before enrollment, reconcile any conflicting text and put the approved decisions from earlier runs into the next plan. After enrollment, the pinned plan and recorded clarifications govern that run.

| Order | Plan | Evidence needed to proceed |
|---|---|---|
| 01 | [MicroVM runtime spike](01-microvm-runtime-spike.md) | A runtime decision backed by real JVM/container and browser workloads, isolation checks, and measurements on both hosts. |
| 02 | [Sandbox runtime and profiles](02-sandbox-runtime-and-profiles.md) | A developer can run and cancel a bounded job in a private VM without starting OpenCode. |
| 03 | [Candidate workspace isolation](03-candidate-workspace-isolation.md) | The guest receives the specified uncommitted candidate, and reset restores a verified clean baseline. |
| 04 | [OpenCode sandbox plugin](04-opencode-sandbox-plugin.md) | An isolated test agent can use only its own VM and authorized reporting tools, even across reload and failure. |
| 05 | [Browser and evidence](05-browser-and-evidence.md) | Guest-local Playwright MCP produces retrievable evidence tied to the candidate after the VM is destroyed. |
| 06 | [Test engineer rollout](06-test-engineer-rollout.md) | The real reviewer meets the zero-approval target in managed and ordinary sessions; rollback is verified. |

From the repository root, start with:

```text
/swarm --plan plans/sandbox/01-microvm-runtime-spike.md
```

Use one row per run, in order. Carry forward the approved HTML report path, selected versions, actual policy and test results, and unresolved limitations. An unavailable platform is **unverified**, not a pass. Host installations, downloads, machine enrollment, and administrative setup remain explicit operator actions; enrolling a plan does not authorize them.

### Future plans — deferred

These files describe separate decisions after Plan 06. They are outside initial rollout and are not prerequisites for it.

- [07 — Additional reviewer sandboxing](07-future-additional-reviewer-sandboxing.md)
- [08 — Sandboxed builder](08-future-sandboxed-builder.md)
- [09 — Sandbox observability](09-future-sandbox-observability.md)

## Architecture and isolation contract

```text
Host: OpenCode session + provider credentials + swarm controller + original checkout
                  |
          Agent sandbox plugin (owns VM, policy, transfer, and teardown)
                  |
       Disposable Linux microVM for this reviewer attempt
       /workspace  |  shell / Node / Python / JDK  |  private Docker
                   |  application + Playwright MCP + Chromium
                  |
       Results and selected evidence returned to the host
```

- **One guest per attempt.** Assign CPU, memory, disk, output, and lifetime bounds. Use a prepared image for speed; do not share writable workspaces, caches, Docker state, or browser profiles between reviews.
- **The host owns the source and policy.** Copy candidate files without a host mount. The reviewer may change or delete guest files for experiments. Final verification identifies the original candidate and uses a clean baseline. Keep provider credentials, host home, SSH agents, host Docker, and controller access outside the guest.
- **Trusted host installation.** This repo's plugin symlink is a development convenience, not a trusted release. Load the sandbox integration, controller, dependencies and policy from operator-approved copies outside the writable candidate. Candidate configuration and plugins must not execute on the host, including at service startup and reload. If that cannot be guaranteed, refuse the review.
- **Only public dependency sources.** Permit dependency reads, their redirects and pull-token flows. Whole-host access on shared distribution/CDN services can expose unrelated resources; restrict the operation and destination or supply the pinned artifact from a read-only cache. Enforce this outside the guest, including nested Docker and browser traffic. Guest-local services can communicate; the host, LAN, production, and unrelated internet destinations remain inaccessible.
- **Only guest execution is preauthorized.** Provide explicit guest tools. Restrict native host tools, Code Mode, host MCPs, and unapproved plugins at execution time. Provisioning or authorization failure cannot select a host shell. Swarm reporting stays on the host and retains its role, candidate, and phase checks.
- **Admission and evidence.** Each invocation needs positive host authorization for its original dispatch. An effective `ask` or `deny` blocks unattended work without prompting. Bind final evidence to the verified clean workspace generation; exploratory artifacts may document findings but cannot establish a clean pass. Safe rollback disables new reviewer dispatch.
- **Local execution on both platforms.** Evaluate [Microsandbox](https://github.com/superradcompany/microsandbox) first: its documented [Docker](https://docs.microsandbox.dev/how-to/docker/docker-in-sandbox), [Playwright](https://docs.microsandbox.dev/how-to/browser-automation/playwright), and [network policy](https://docs.microsandbox.dev/networking/overview) match this workload. [Matchlock](https://github.com/jingkaihe/matchlock) is the alternative if a material requirement fails. It uses Firecracker on Linux and Apple's Virtualization framework on macOS. The requirement is a hardware-isolated Linux guest on both hosts, not one hypervisor binary.

## Configuration ownership

| Location | Owns |
|---|---|
| [`home/.config/opencode/agents/test-engineer.md`](../../home/.config/opencode/agents/test-engineer.md) | Model-neutral role, exact tool permissions, review and evidence instructions. |
| [`config/opencode/common.json`](../../config/opencode/common.json) | Proposed sandbox plugin registration and agent assignment alongside the existing swarm plugin. |
| `config/opencode/sandbox/` (proposed) | Versioned guest profile, network rules, image recipe and tool versions. |
| `home/.config/opencode/plugins/agent-sandbox/` (proposed) | Host-side runtime integration, session ownership, guest tools and evidence retrieval. |
| [`config/opencode/profiles/`](../../config/opencode/profiles/) | Existing machine-specific model and provider policy. Generated files remain owned by `oc2 --setup`. |

Example **proposed** addition to the isolated review service's `plugins` array. The relative path here resolves inside its pinned installation, **not** inside the current `~/.config/opencode/plugins` symlink. These options belong to the plugin, not OpenCode core:

```json
{
  "package": "./plugins/agent-sandbox",
  "options": {
    "runtime": "microsandbox",
    "agents": {
      "test-engineer": { "profile": "test-engineering", "required": true }
    }
  }
}
```

The initial sizing proposal is 4 vCPUs, 8 GiB RAM, and 32 GiB disk per attempt. Plan 01 supplies measurements; Plan 02 records the chosen defaults. Plan 04 uses a test agent; only Plan 06 activates the production assignment.
