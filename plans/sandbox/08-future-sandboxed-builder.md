# Future 08 — Isolate the builder and control patch import

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract.

**Deferred.** Depends on the guest execution and candidate transfer proven for the test engineer. The production builder owns permanent edits, so it needs a separate design decision about writing back to the host.

## Scope

- Start from a verified baseline, grant write access only to a private guest workspace, and generate a proposed change set. Do not share a writable checkout or expose generic host file operations.
- Define which host component may authorize and apply that change set during `BUILDING`. Verify base identity, allowed paths, file kinds, modes, deletions and conflicts before applying. Preserve unrelated staged, unstaged and untracked changes. Treat imported content as data.
- Specify atomicity, cancellation, duplicate requests and rollback before enabling import. After acceptance, fingerprint the new host candidate and dispatch independent reviewers through the existing controller.

## Acceptance before adoption

Demonstrate a successful change and rejected stale, partial and out-of-scope changes. Verify no partial writes on failure, no duplicate effects on retry, no clobbered concurrent user changes, and no reviewer path to invoke the importer. Record the operator decision on import authority and the complete build-to-review evidence.
