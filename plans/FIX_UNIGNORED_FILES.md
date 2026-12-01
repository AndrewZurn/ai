# TODO: Explain candidate invalidation and improve recovery UX

## Incident

Run: `run_3eb1b2bc706441978769dbab3cee0e3b`
Repository: `/Users/andrewzurn/dev/dexcom/platform/partner-sync-services`
Plan: `plans/steps/01-foundation.md`
Candidate: `1:9f925c877ef3e155a95d217fc8af4327b139049ab49f235218b441f0a7075f2e`

During independent review, the controller reported:
“Candidate contents changed. Resume to build and obtain new approvals
from all required reviewers.”

It interrupted the test engineer before submission. Specification and
adversarial reviews had approved without findings. Overall approval was
never issued, and no final HTML report exists.

The user suspected overlapping agent edits and did not want to resume
without understanding the cause.

## Diagnosis and evidence

The test engineer ran:

```text
./gradlew pipelineTest pipelineIntegrationTest bootJar pipelineBootJar --rerun-tasks
```

Its saved OpenCode message snapshot records exactly two changed paths:

```text
oura-sync-service/.kotlin/sessions/kotlin-compiler-7279686168719692885.salive
oura-sync-service/buildSrc/.kotlin/sessions/kotlin-compiler-7355192657452864937.salive
```

These are temporary Kotlin compiler-session files. Applicable ignore
files did not exclude `.kotlin/`. Both session directories were empty
when inspected later.

Evidence:

- Test-engineer session: `ses_8a34742309dd451e886298f896489966`
- Gradle tool-call message: `msg_22edb82af0011oyaiheJ9tdeSO`
- Native snapshot:
  `c07129ab82d03225706975c3e497feea57c2c4d8`
  → `e380e3ccc5081db8cd6559ed5bf1427699498c7b`
- Original block timestamp: `1796082792736`
- Review log:
  `/private/var/folders/_m/30vlc0bd0gbbfz6383pdzzc80000gn/T/opencode/foundation-review.mF9HBH/gradle.log`

The other managed sessions showed no overlapping source edits:
builder had no tool calls during review; orchestrator and other
reviewers performed read-only inspection/workflow calls.

The plugin ledger alone lacked file-level mismatch evidence. The
diagnosis became possible through native session snapshots, retrieved
using read-only OpenCode API calls. The check was interrupted, not
rejected by a failing-test verdict.

## Relevant implementation

- `lib/snapshot.js`: fingerprints Git index, HEAD, non-ignored files,
  permissions and contents; returns aggregate digest and file list.
- `lib/controller.js`, `checkCandidate()`: blocks on digest mismatch
  without retaining the changed-path comparison.
- `lib/controller.js`, `block()` and `stopParticipants()`: persist the
  block and interrupt managed participants.
- `lib/plugin.js`: permits approved exploratory test-engineer shell
  checks and reacts to filesystem events/recovery sweeps.
- `lib/controller.js`, `externalPrompt()`: treats ordinary user input
  as requirement clarification and blocks the workflow.

## Proposed improvements — not implemented

- [x] Retain content-free per-path fingerprints, HEAD/index identities, and
      bounded mismatch diagnostics at candidate submission and invalidation.
- [x] Show added/deleted/content/mode/index/HEAD changes in status and the
      controller's candidate-invalidation block reason, even if transient files
      disappear later. Diagnostics are limited to 20 changes.
- [ ] Correlate session/tool activity where evidence supports attribution.
      Distinguish observation from proof of who caused a change.
- [ ] Explain cancellation as controller-triggered, not a reviewer verdict
      or generic “interrupted by user” event. Candidate-invalidation blocks now
      identify the controller cause and say participant stopping was attempted;
      broader cancellation/recovery messages still need review.
- [x] Warn test engineers that build tools can write unignored metadata; ask
      them to check `.gitignore` and use an external temporary directory where
      possible. Do not silently ignore arbitrary paths or weaken gates.
- [ ] Provide a read-only diagnostic/status route that does not turn
      informational questions into requirement changes.
- [x] Preserve the first cause for each blocked episode separately from later
      clarification reasons; avoid duplicate controller notifications while
      the run remains blocked.
- [ ] Avoid storing file contents, credentials, or unbounded tool output.

## Regression scenarios

- Temporary compiler files appear and disappear during a review.
- Real source edits still invalidate the candidate.
- Mode, index and HEAD changes are identified separately.
- Diagnostic questions preserve requirements and approval safeguards.
- Actual requirement changes still invalidate approvals.
- Cancellation identifies the interrupted participant and causal event.

## Repository mitigation

A `.kotlin/` entry in `oura-sync-service/.gitignore` would cover both
affected directories. This is a repository change requiring a new
candidate and required reviews—not permission to reuse old approvals.

## Current boundary

The run remains BLOCKED. This investigation changed no files.
Do not resume, alter run storage, waive reviews, or modify the application
from this follow-up task without explicit authorization.
