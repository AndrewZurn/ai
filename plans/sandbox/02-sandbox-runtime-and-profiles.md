# 02 — Run a bounded test job without OpenCode

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract. This plan defines the scope of this run.

**Entry:** Plan 01 evidence identifies a qualifying runtime on macOS and Arch/Omarchy. Before enrollment, record the selected runtime/version, per-architecture image inputs, registry hosts, and sizing results. Implement one backend.

## Deliverable

Build the host-side runtime module under `home/.config/opencode/plugins/agent-sandbox/`. Provide a small local entry point for an operator to check prerequisites and run a test job without OpenCode. Put the owned `test-engineering` profile, public-registry policy and image recipe under `config/opencode/sandbox/`. These are new plugin inputs, not OpenCode core fields. Defer agent registration and candidate selection.

## Implementation

1. Define and validate a versioned profile: image identity, vCPU/memory/disk limits, command and attempt deadlines, bounded output, approved network policy, guest-private Docker and browser capability. Start with Plan 01's measured defaults. Resolve configuration from trusted installation paths, not the repository being tested. Reject missing, unknown or unsupported settings; a misspelled restriction must not become a runtime default.
2. Build a pinned native guest image for each host architecture. Include the Node, Python, JVM, Docker/Compose and Playwright tool versions used by the fixtures. Document separate, explicitly authorized image preparation. VM creation must not implicitly install host software. Keep clean base images reusable; keep mutable caches and disks private to the job.
3. Provide prerequisite checks, create, execute, bounded file transfer, inspect, stop, and destroy. Return exit code, termination reason, output and truncation indicators. Support working directories, cancellation and background test servers. Pass commands as guest input; never interpolate them into a host shell. Do not inherit host environment, home, SSH agent or Docker socket.
4. Apply and verify host-enforced public-registry-only egress **before** accepting a job; publish no guest ports. An empty/broken policy must block execution or select an explicitly verified offline mode, never an unrestricted default. Package denial is a job diagnostic. Keep local VM ownership records and enforce resource/lifetime bounds; remove only owned resources on partial startup, cancellation, normal completion and orphan recovery.

Package the runtime and policy from an operator-approved revision into a versioned installation outside the candidate. Verify installed bytes against a trusted manifest, including transitive executable dependencies. Do not load through the development plugin symlink in `scripts/links.txt` or rebuild from a dirty checkout at review time. Keep this installation distinct from guest image preparation. Carry forward the spike's operation/path, redirect and token constraints; reject an unsupported rule rather than reducing it to a hostname allow.

## Test plan and acceptance

- With offline unit tests, cover malformed profiles, unsupported versions, command arguments, bounded output, timeout vs process failure, canceled startup, repeated destroy, and concurrent owners. Simulate a crash between VM creation and ownership recording; recovery must not delete another VM.
- With a real guest on both targets, run a shell pipeline, retain a background server across calls, read its response inside the guest, and return a known exit code. Show that an approved dependency resolves and a forbidden destination fails from both shell and private Docker. Verify effective resource limits and teardown.
- With the runtime absent or the policy unverifiable, return actionable diagnostics and run no host substitute. Change the working-tree runtime and policy after installation: the pinned runtime must load neither change. Reject a substituted installation symlink. Verify an unrelated resource on an approved shared endpoint is still denied.
- Hand off the versioned profile, supported runtime contract, provision/run/cleanup instructions, unit and real-runtime results. Plan 03 must be able to supply workspace bytes without granting a host mount.
