# 03 — Transfer and restore the exact candidate

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract. This plan defines the scope of this run.

**Entry:** Plan 02 provides a selected runtime with private disks, bounded copy and lifecycle control. Record the accepted runtime/profile version before enrollment. **Outcome:** An agent may freely edit its guest workspace; the host checkout remains the source of truth.

## Implementation

1. Use the semantics of [`snapshot.js`](../../home/.config/opencode/plugins/swarm/lib/snapshot.js). Bind a transfer to the enrolled candidate ID, digest, HEAD/index fingerprints and reviewed file manifest. For ordinary subagent use, capture the equivalent baseline at dispatch. Never substitute `git archive HEAD` or a fresh clone: neither represents unstaged and untracked work.
2. Build an immutable baseline outside the guest. Preserve working bytes, executable modes, links as links, and deletions. Supply the reviewed diff and staged/unstaged distinction needed for Git inspection without exposing host `.git` configuration, hooks, credential helpers or remotes. Support unborn HEAD. If a representation (for example a submodule) is unsupported, identify it and block exact verification.
3. Apply existing candidate-ignore and artifact rules. Never drop a tracked path just because it looks like build output. Reject secrets or disallowed file types before transfer; when such a path belongs to the candidate, report the conflict rather than silently verifying fewer files. Do not dereference external or replaced parent links, including during concurrent checkout changes.
4. Transfer to a fresh private `/workspace`. Validate guest contents, modes and links against the expected manifest before releasing it to the reviewer. Incomplete or raced transfers produce no usable workspace. Recheck the host candidate at handoff/submission using existing swarm rules.
5. Reset from the immutable baseline. Remove exploratory files, stop leftover processes and discard any modified tooling, Docker state or writable caches that could invalidate a clean verification. A fresh guest from the trusted base is sufficient. Report which baseline was restored.

**Git transfer boundary:** Export only the reviewed working files and the path-scoped HEAD/index/working comparison data needed to explain their changes. Check both sides of every diff, staged blobs, deleted content, link targets and any derived patch against the same transfer policy before releasing any bytes. Do not copy a host object database, pack, alternate, reflog, history or host Git configuration. If inspection needs inputs that cannot be exported, block exact verification; a redacted diff is not an exact input.

**Workspace generation:** Assign a fresh host-issued generation ID on initial capture and each successful reset. Bind it to the verified baseline and attempt, invalidate the prior guest, and expose the ID to command and artifact recording. A failed reset cannot create a clean generation.

## Test plan and acceptance

- Fixture: different HEAD, index and working versions of one path, an untracked test, tracked deletion, ignored untracked output, tracked output matching an ignore pattern, executable, and symlink. Compare expected and guest views, including a repository with no commits.
- Negative cases: excluded sensitive candidate file, external link, parent changed during copy, unsupported file, interrupted copy and host change after dispatch. Use synthetic sensitive values present **only** in a staged blob and **only** on the removed side of a diff. Assert blocked transfers expose neither value in the guest, logs or diagnostics. An unrelated history blob must never arrive in an otherwise valid transfer.
- Modify/delete files, alter a test tool, and leave a server running in the guest. Reset, compare identities, repeat the original check, and verify no process or modification carried forward. The host digest must still match. Two concurrent attempts must have separate writable state.
- Run the guest transfer/reset fixture on Apple Silicon macOS and Arch/Omarchy with KVM. Hand off results by host, the capture/verify/reset interface and supported Git semantics. No permanent changes are imported from a guest.
