# 06 — Roll out the autonomous test engineer

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract. This plan defines the scope of this run.

**Entry:** Plans 01–05 have passed on Apple Silicon macOS and Arch/Omarchy with KVM. Record the pinned runtime, image digests, tested OpenCode version, registry policy, tool contract and evidence references before enrollment. **Outcome:** A normal `test-engineer` review runs unattended inside its own microVM; the builder still owns permanent changes.

## Rollout

1. Assign only `test-engineer` to the required `test-engineering` profile in `config/opencode/common.json`. Preserve the swarm plugin and options and the machine model/provider policies. Select the pinned host installation and trusted service topology proven in Plan 04. Never resolve host plugin code through the checkout's development symlink or discover plugins/config in the candidate. Keep `oc2 --setup` offline and idempotent; never commit generated local config or agent files.
2. Replace the command patterns in `home/.config/opencode/agents/test-engineer.md` with default deny and exact allows for the verified guest shell, read/glob/grep, status, reset, Playwright and artifact tools, plus the controller-authorized swarm status/context/report tools. Use explicit names from Plan 04–05, not a broad future tool prefix. Keep session ownership and phase checks at execution time. Host shell, Code Mode, other host tools and subdelegation remain unavailable.
3. Update `home/.config/opencode/AGENTS.md` so the guest-only exception covers arbitrary shell, `npx` and package installs within the approved public registry policy, disposable edits, background servers, and private Docker. Host setup still requires operator permission. Retain independent review, candidate reset before clean final verification, UI evidence, finding ownership, ledger pagination, verdicts and ordinary subagent reporting. Update swarm instructions that currently direct this reviewer to host Playwright.
4. Document operator setup, read-only diagnostics, image preparation, evidence retrieval, common blocked conditions, and rollback in the repository and plugin READMEs. Separate one-time host setup from review-time approvals. Verify fresh profile generation for both work and personal. Change profile generation or link scripts only if needed for installation.
5. Roll back to **reviewer unavailable**: deny new dispatch in both managed and ordinary paths before revoking existing admissions and cleaning up owned VMs. Keep the mandatory review blocked; never skip it or restore host shell as a fallback. Test a new delegation through each path after rollback and after reload. Re-enabling legacy host testing would be a separate, explicit operator change outside this rollback.

## Acceptance and release evidence

| Scenario | Required result |
|---|---|
| Normal managed swarm | The builder hands off an uncommitted candidate; the test engineer runs Node/Python/shell, real Gradle/Testcontainers and Compose checks, and independently tests a web flow through guest Playwright MCP. Review produces evidence, a correct verdict and zero test-engineer command approval requests. Use representative candidates as needed. |
| Ordinary delegation | The same reviewer can run guest checks and return a severity-ordered report without an enrolled swarm or a host fallback. |
| Exploration | Create and run a temporary regression test, demonstrate its result, reset the guest, verify the clean candidate and confirm the host digest is unchanged. |
| Registry or infrastructure unavailable | Public dependency pulls work through allowed endpoints; a denial identifies the missing dependency and allows other checks to continue. Missing runtime or required evidence blocks approval. |
| Retry, cancellation, reload, concurrency | Fresh isolated attempts, no surviving canceled work, separate browser state, and no guest execution during report-only recovery or after submission. A changed candidate cannot inherit approval. |
| Configuration | Work and personal profiles render the intended role without broadening provider access. Other reviewers and their browsers continue to work. Missing plugin or safe rollback prevents dispatch; a restrictive `ask` or `deny` produces no guest execution or prompt. Self-review of this repository cannot load working-tree plugin code. |

Run the affected profile, swarm, sandbox and (if changed) link tests; use isolated temporary homes for setup and rollback. Before approval, supply a **separate completed acceptance swarm** from an isolated installation using a real guest and the delivered reviewer. Include its report, per-platform results, approval-event counts and validated clean-generation evidence. The HTML report for the **enrolling Plan 06 run** is a post-approval handoff, not an input to its own approval.
