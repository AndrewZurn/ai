# Future 09 — Show sandbox activity in the swarm command deck

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract.

**Deferred.** Depends on stable lifecycle, denial and evidence records from the test engineer rollout. Basic diagnostics needed to run or recover the sandbox belong to Plans 02–06; this plan makes them easier to see.

## Scope

- Extend the existing swarm operator views with session/candidate ownership, VM state, elapsed time, resource limits and observed usage where available. Distinguish provisioning, running checks, policy denial, cleanup and unavailable runtime.
- Link retained evidence and summarize blocked dependency destinations. Treat guest output as untrusted. Omit credentials, source contents, sensitive command arguments and registry query strings.
- Preserve read-only inspection and existing operator authorization. Display missing or stale observations explicitly. Keep telemetry bounded; an unavailable monitor must not affect review execution or verdicts.

## Acceptance before adoption

Exercise parallel reviews, retry, cancellation, report-only continuation and orphan cleanup. Verify that each event and artifact maps to the correct attempt and that older runs without sandbox metadata still render. Check terminal and web views with representative redacted data; include browser evidence for changes to the web monitor.
