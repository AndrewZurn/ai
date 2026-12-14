# Future 07 — Sandbox additional reviewers

**Agent context:** See the [sandbox README](./README.md) for the roadmap, dependencies, and isolation contract.

**Deferred.** Consider after the test engineer rollout has passed on both platforms. Decide which additional reviewers benefit from a VM before assigning any production role.

## Scope

- Pilot `adversarial-reviewer` and `ui-design-reviewer` separately. Give the former a code-review profile and the latter a dedicated browser profile only when their review duties require them. Review the verified guest copy with read-only candidate inputs, no host mount or host file tool, and independent verdicts.
- Give each session, candidate and retry its own workspace, mutable state and evidence. Browser reviewers must never share a browser profile. Preserve mandatory/optional selection, dependency ordering, report-only recovery and static fail-closed behavior.

## Acceptance before adoption

Run a parallel review on one candidate. Show distinct VM owners and evidence, independent reports, unchanged host contents, cleanup on cancellation and no tool access across roles. Compare resource use and review time with the Plan 06 baseline. Promote roles individually; keep builder sandboxing out of this plan.
